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
    if (!origin || whitelist.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  }
};

const app = express();
app.use(cors(corsOptions));
app.use(express.json());

// --- Константы и ABI ---
const FORWARDER_ADDRESS = process.env.FORWARDER_ADDRESS;
const VOTING_ADDRESS = (process.env.VOTING_ADDRESS || "").toLowerCase();

const FORWARDER_ABI = [
  "function execute((address from,address to,uint256 value,uint256 gas,uint256 nonce,bytes data) req, bytes signature) external returns (bool, bytes)",
  "function verify((address from,address to,uint256 value,uint256 gas,uint256 nonce,bytes data) req, bytes signature) external view returns (bool)"
];

const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL);
const relayerWallet = new ethers.Wallet(process.env.RELAYER_PRIVATE_KEY, provider);

const MAX_REQUEST_GAS = BigInt(process.env.MAX_REQUEST_GAS || "800000");

// --- Эндпоинт ---
app.post("/api/relay", async (req, res) => {
  let { request, signature } = req.body;

  if (!request || !signature) {
    return res.status(400).json({ success: false, error: "Missing request or signature" });
  }

  if ((request.to || "").toLowerCase() !== VOTING_ADDRESS) {
    return res.status(400).json({ success: false, error: "Invalid target contract" });
  }

  try {
    const forwarder = new ethers.Contract(FORWARDER_ADDRESS, FORWARDER_ABI, relayerWallet);

    // --- Преобразуем все uint256 поля в строки для проверки подписи ---
    const typedRequest = {
      ...request,
      value: request.value.toString(),
      gas: request.gas.toString(),
      nonce: request.nonce.toString()
    };

    console.log("📩 Incoming request:", typedRequest);
    console.log("🖊 Signature:", signature);

    // --- Проверка подписи ---
    const isValid = await forwarder.verify(typedRequest, signature);
    console.log("🔍 Signature valid?", isValid);

    if (!isValid) {
      return res.status(400).json({ success: false, error: "Signature verification failed" });
    }

    // --- Ограничение газа ---
    let gasLimit = BigInt(request.gas || "0");
    if (gasLimit > MAX_REQUEST_GAS) gasLimit = MAX_REQUEST_GAS;

    // --- Симуляция выполнения ---
    try {
      await forwarder.callStatic.execute(typedRequest, signature, { gasLimit });
    } catch (simErr) {
      return res.status(400).json({ success: false, error: "Execution simulation failed", details: simErr.message });
    }

    // --- Настоящая отправка ---
    const tx = await forwarder.execute(typedRequest, signature, { gasLimit });
    const receipt = await tx.wait();

    res.status(200).json({ success: true, txHash: receipt.transactionHash });
  } catch (err) {
    console.error("Relayer error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// --- Корневой GET ---
app.get("/", (req, res) => res.send("Relayer server is running ✅"));

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`✅ Relayer listening on port ${PORT}`));
