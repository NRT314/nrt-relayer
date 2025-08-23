// server.js
const express = require("express");
const cors = require("cors");
const { ethers } = require("ethers");
require("dotenv").config();

// ----- CORS -----
const whitelist = [
  "http://localhost:5173",
  "https://newrussiatoken.netlify.app",
  "https://newrussia.online",
];
const corsOptions = {
  origin(origin, cb) {
    if (!origin || whitelist.includes(origin)) return cb(null, true);
    return cb(new Error("Not allowed by CORS"));
  },
};

const app = express();
app.use(cors(corsOptions));
app.use(express.json({ limit: "256kb" }));

// ----- Env / Addresses -----
const FORWARDER_ADDRESS =
  (process.env.FORWARDER_ADDRESS || "").trim() ||
  "0xDd65a28DE55c4328Ebd3aED01d6B4779335694AE";
const VOTING_ADDRESS = (
  (process.env.VOTING_ADDRESS || "").trim() ||
  "0x44b826DCB5F585A4A7eca2fEc645efC711BFa83f"
).toLowerCase();

const MAX_REQUEST_GAS = BigInt(process.env.MAX_REQUEST_GAS || "800000");

const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL);
const relayerWallet = new ethers.Wallet(process.env.RELAYER_PRIVATE_KEY, provider);

// ----- Forwarder ABI (OZ-style) -----
const FORWARDER_ABI = [
  "function getNonce(address from) view returns (uint256)",
  "function verify((address from,address to,uint256 value,uint256 gas,uint256 nonce,bytes data) req, bytes signature) view returns (bool)",
  "function execute((address from,address to,uint256 value,uint256 gas,uint256 nonce,bytes data) req, bytes signature) payable returns (bool, bytes)",
];

const forwarder = new ethers.Contract(FORWARDER_ADDRESS, FORWARDER_ABI, relayerWallet);

// EIP-712 types
const TYPES = {
  ForwardRequest: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "gas", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "data", type: "bytes" },
  ],
};

// normalize request to correct types
function normalizeRequest(req) {
  return {
    from: ethers.getAddress(req.from),
    to: ethers.getAddress(req.to),
    value: BigInt(req.value ?? 0),
    gas: BigInt(req.gas ?? 0),
    nonce: BigInt(req.nonce ?? 0),
    data: req.data,
  };
}

// try decode Error(string) revert data
function tryDecodeRevert(dataHex) {
  try {
    if (!dataHex || dataHex === "0x") return null;
    const selector = dataHex.slice(0, 10).toLowerCase();
    if (selector === "0x08c379a0") {
      const abi = ethers.AbiCoder.defaultAbiCoder();
      const reason = abi.decode(["string"], "0x" + dataHex.slice(10))[0];
      return String(reason);
    }
    return null;
  } catch {
    return null;
  }
}

// health
app.get("/", (_req, res) => res.send("Relayer server is running ✅"));

// main endpoint
app.post("/api/relay", async (req, res) => {
  try {
    const { request, signature } = req.body || {};
    if (!request || !signature) {
      return res.status(400).json({ success: false, error: "Missing request or signature" });
    }

    console.log("📩 Incoming request:", request);
    console.log("🖊 Signature:", signature);

    if ((request.to || "").toLowerCase() !== VOTING_ADDRESS) {
      return res.status(400).json({ success: false, error: "Invalid target contract" });
    }

    const network = await provider.getNetwork();
    console.log("🌐 Relayer chainId:", Number(network.chainId));

    const domain = {
      name: "MinimalForwarder",
      version: "0.0.1",
      chainId: Number(network.chainId),
      verifyingContract: FORWARDER_ADDRESS,
    };
    console.log("🧾 Domain used by server:", domain);

    const norm = normalizeRequest(request);

    // off-chain recover
    let recovered;
    try {
      recovered = ethers.verifyTypedData(domain, TYPES, norm, signature);
      console.log("👤 Recovered signer:", recovered);
      console.log("👤 request.from     :", ethers.getAddress(norm.from));
    } catch (e) {
      console.error("❌ Off-chain typed-data verify failed:", e?.message || e);
      return res.status(400).json({ success: false, error: "Off-chain signature recovery failed" });
    }

    if (ethers.getAddress(recovered) !== ethers.getAddress(norm.from)) {
      return res.status(400).json({ success: false, error: "Recovered signer mismatch" });
    }

    // nonce check
    const onchainNonce = await forwarder.getNonce(norm.from);
    console.log("🔢 Nonce on-chain =", onchainNonce.toString(), "| request.nonce =", norm.nonce.toString());
    if (BigInt(onchainNonce.toString()) !== norm.nonce) {
      return res.status(400).json({ success: false, error: "Nonce mismatch" });
    }

    // forwarder.verify on-chain
    const okSig = await forwarder.verify(norm, signature);
    console.log("🔍 forwarder.verify(...) =", okSig);
    if (!okSig) {
      return res.status(400).json({ success: false, error: "Signature verification failed (forwarder.verify=false)" });
    }

    // gas cap
    let gasLimit = norm.gas;
    if (gasLimit > MAX_REQUEST_GAS) gasLimit = MAX_REQUEST_GAS;

    // ---- ethers v6: static call ----
    let simOk = false;
    let simRet = "0x";
    try {
      const [success, ret] = await forwarder.execute.staticCall(norm, signature, { gasLimit });
      simOk = success;
      simRet = ret;
      console.log("🧪 execute.staticCall success =", success);
      if (!success) {
        const reason = tryDecodeRevert(ret);
        console.log("🧪 staticCall revert data =", ret);
        if (reason) console.log("🧪 Revert reason:", reason);
      }
    } catch (e) {
      // some forwarders bubble revert; ethers v6 throws
      const data =
        e?.data ||
        e?.info?.error?.data ||
        e?.error?.data ||
        e?.value ||
        e?.shortMessage ||
        e?.message;
      const reason = typeof data === "string" ? tryDecodeRevert(data) : null;
      console.error("❌ execute.staticCall threw:", e?.shortMessage || e?.message || e);
      return res.status(400).json({
        success: false,
        error: "Execution simulation threw",
        details: String(e?.shortMessage || e?.message || e),
        reason: reason || undefined,
      });
    }

    if (!simOk) {
      const reason = tryDecodeRevert(simRet) || "Target call failed (meta-tx). Possibly isTrustedForwarder mismatch or business-rule revert.";
      return res.status(400).json({ success: false, error: "Execution simulation failed", reason });
    }

    // real send
    const tx = await forwarder.execute(norm, signature, { gasLimit });
    console.log("🚀 Sent tx:", tx.hash);

    // Wait for 1 block confirmation
    const receipt = await tx.wait(1);
    console.log("✅ Mined:", receipt.transactionHash, "status:", receipt.status);
    
    // Always return the initial transaction hash for consistency
    return res.status(200).json({
        success: true,
        txHash: tx.hash,
    });
    
  } catch (err) {
    console.error("💥 Relayer error:", err);
    return res.status(500).json({ success: false, error: err?.message || "Internal error" });
  }
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`✅ Relayer listening on port ${PORT}`));