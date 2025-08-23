// server.js
const express = require("express");
const cors = require("cors");
const { ethers } = require("ethers");
require("dotenv").config();

// --- CORS ---
const whitelist = [
  "http://localhost:5173",
  "https://newrussiatoken.netlify.app",
  "https://newrussia.online"
];
const corsOptions = {
  origin: function (origin, callback) {
    if (!origin || whitelist.includes(origin)) callback(null, true);
    else callback(new Error("Not allowed by CORS"));
  }
};

const app = express();
app.use(cors(corsOptions));
app.use(express.json());

// --- Addresses / ABI ---
const FORWARDER_ADDRESS = process.env.FORWARDER_ADDRESS || "0x5b56B2b084F8f4164aa0De2F0a122C004144cbB2";
const VOTING_ADDRESS = (process.env.VOTING_ADDRESS || "0x329C14fA17E3AbA3E2e595C1Fe8EE727a99A3d27").toLowerCase();

const FORWARDER_ABI = [
  "function getNonce(address from) view returns (uint256)",
  "function verify((address from,address to,uint256 value,uint256 gas,uint256 nonce,bytes data) req, bytes signature) external view returns (bool)",
  "function execute((address from,address to,uint256 value,uint256 gas,uint256 nonce,bytes data) req, bytes signature) external returns (bool, bytes)"
];

const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL);
const relayerWallet = new ethers.Wallet(process.env.RELAYER_PRIVATE_KEY, provider);

const MAX_REQUEST_GAS = BigInt(process.env.MAX_REQUEST_GAS || "800000");
const MAX_PRI_FEE_GWEI = process.env.MAX_PRI_FEE_GWEI || "2";
const MAX_FEE_GWEI = process.env.MAX_FEE_GWEI || "60";

// helper: normalize request fields to correct types for EIP-712 and contract call
function normalizeRequest(req) {
  // allow value/gas/nonce as strings or numbers
  const toBig = (v) => (typeof v === "bigint" ? v : BigInt(v));
  return {
    from: req.from,
    to: req.to,
    value: toBig(req.value || 0),
    gas: toBig(req.gas || 0),
    nonce: toBig(req.nonce || 0),
    data: req.data
  };
}

app.get("/", (req, res) => {
  res.send("Relayer server is running ✅");
});

app.post("/api/relay", async (req, res) => {
  const { request, signature } = req.body || {};
  if (!request || !signature) {
    return res.status(400).json({ success: false, error: "Missing request or signature" });
  }

  // quick safety check: target contract
  if ((request.to || "").toLowerCase() !== VOTING_ADDRESS) {
    return res.status(400).json({ success: false, error: "Invalid target contract" });
  }

  // log incoming payload
  console.log("📩 Incoming request:", {
    from: request.from,
    to: request.to,
    value: String(request.value),
    gas: String(request.gas),
    nonce: String(request.nonce),
    data: request.data?.slice(0, 18) + "...",
  });
  console.log("🖊 Signature:", signature);

  try {
    const network = await provider.getNetwork();
    const chainId = Number(network.chainId);
    console.log("🌐 Relayer connected to chain ID:", chainId);

    // --- EIP-712 domain/types the SERVER uses ---
    const domainServer = {
      name: "MinimalForwarder",
      version: "0.0.1",
      chainId, // <— из RPC провайдера (должен быть 137)
      verifyingContract: FORWARDER_ADDRESS
    };
    const types = {
      ForwardRequest: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "gas", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "data", type: "bytes" }
      ]
    };

    const reqForSig = normalizeRequest(request);

    // --- Offchain verify (diagnostic): recover signer from signature ---
    let recovered;
    try {
      recovered = ethers.verifyTypedData(domainServer, types, reqForSig, signature);
    } catch (e) {
      console.error("❌ verifyTypedData threw:", e);
    }

    console.log("🧾 Domain used by server:", domainServer);
    console.log("👤 Recovered signer:", recovered);
    console.log("👤 request.from    :", request.from);

    if (!recovered || recovered.toLowerCase() !== request.from.toLowerCase()) {
      return res.status(400).json({
        success: false,
        error: "Signature verification failed (offchain)",
        details: {
          recovered,
          expectedFrom: request.from,
          domainUsedByServer: domainServer
        }
      });
    }

    // --- Onchain verify via forwarder ---
    const forwarder = new ethers.Contract(FORWARDER_ADDRESS, FORWARDER_ABI, relayerWallet);

    // Optional: check nonce on-chain to give nicer error
    try {
      const onchainNonce = await forwarder.getNonce(request.from);
      console.log("🔢 Onchain nonce =", onchainNonce.toString(), " | request.nonce =", String(request.nonce));
    } catch (e) {
      console.warn("⚠️ getNonce failed (non-critical for diag):", e?.message || e);
    }

    const isValid = await forwarder.verify(reqForSig, signature);
    console.log("🔍 forwarder.verify(...) =", isValid);

    if (!isValid) {
      return res.status(400).json({
        success: false,
        error: "Signature verification failed (onchain forwarder.verify)",
        details: { domainUsedByServer: domainServer }
      });
    }

    // --- Gas limit capping ---
    let gasLimit = reqForSig.gas;
    if (gasLimit > MAX_REQUEST_GAS) gasLimit = MAX_REQUEST_GAS;

    // --- Simulate ---
    try {
      await forwarder.callStatic.execute(reqForSig, signature, { gasLimit });
    } catch (simErr) {
      return res.status(400).json({
        success: false,
        error: "Execution simulation failed",
        details: simErr.message || String(simErr)
      });
    }

    // --- Send ---
    const tx = await forwarder.execute(reqForSig, signature, {
      gasLimit,
      maxPriorityFeePerGas: ethers.parseUnits(MAX_PRI_FEE_GWEI, "gwei"),
      maxFeePerGas: ethers.parseUnits(MAX_FEE_GWEI, "gwei")
    });
    console.log("🚀 Sent tx:", tx.hash);

    const receipt = await tx.wait();
    console.log("✅ Mined:", receipt.transactionHash, "status:", receipt.status);

    return res.status(200).json({ success: true, txHash: receipt.transactionHash });
  } catch (err) {
    console.error("💥 Relayer error:", err);
    return res.status(500).json({ success: false, error: err.message || String(err) });
  }
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`✅ Relayer listening on port ${PORT}`));
