const express = require("express");
const cors = require("cors");
const { ethers } = require("ethers");
require("dotenv").config();

// --- CORS ---
const whitelist = [
  "http://localhost:5173",           // локальный фронтенд
  "https://newrussiatoken.netlify.app", // Netlify
  "https://newrussia.online"            // новый продакшен домен
];

const corsOptions = {
  origin: function (origin, callback) {
    if (!origin || whitelist.includes(origin)) {
      callback(null, true);
    } else {
      console.warn("❌ Blocked by CORS:", origin);
      callback(new Error("Not allowed by CORS"));
    }
  }
};

const app = express();
app.use(cors(corsOptions));
app.use(express.json());

// --- Константы и ABI ---
const FORWARDER_ADDRESS = process.env.FORWARDER_ADDRESS || "0x5b56B2b084F8f4164aa0De2F0a122C004144cbB2";
const VOTING_ADDRESS = (process.env.VOTING_ADDRESS || "0xCD6e3B6d38Cf4A0f966C96AF6b93A6711273A525").toLowerCase();

const FORWARDER_ABI = [
  "function execute((address from,address to,uint256 value,uint256 gas,uint256 nonce,bytes data) req, bytes signature) external returns (bool, bytes)",
  "function verify((address from,address to,uint256 value,uint256 gas,uint256 nonce,bytes data) req, bytes signature) external view returns (bool)"
];

const provider = new ethers.JsonRpcProvider(process.env.POLYGON_RPC_URL);
const relayerWallet = new ethers.Wallet(process.env.RELAYER_PRIVATE_KEY, provider);
const MAX_REQUEST_GAS = BigInt(process.env.MAX_REQUEST_GAS || "800000");

// --- Основной эндпоинт ---
app.post("/api/relay", async (req, res) => {
  const { request, signature } = req.body;

  console.log("📩 Incoming request:", JSON.stringify(request));
  console.log("🖊 Signature:", signature);

  const network = await provider.getNetwork();
  console.log("🌐 Relayer connected to chain ID:", network.chainId);

  if (network.chainId !== 137n) {
    return res.status(500).json({ success: false, error: `Wrong chainId: ${network.chainId}, expected 137` });
  }

  if (!request || !signature) {
    return res.status(400).json({ success: false, error: "Missing request or signature" });
  }

  if ((request.to || "").toLowerCase() !== VOTING_ADDRESS) {
    return res.status(400).json({ success: false, error: "Invalid target contract" });
  }

  try {
    const forwarder = new ethers.Contract(FORWARDER_ADDRESS, FORWARDER_ABI, relayerWallet);

    // --- 1) проверка подписи ---
    const isValid = await forwarder.verify(request, signature);
    console.log("🔍 Signature valid?", isValid);

    if (!isValid) {
      return res.status(400).json({ success: false, error: "Signature verification failed" });
    }

    // --- 2) ограничение газа ---
    let gasLimit = BigInt(request.gas || "0");
    if (gasLimit > MAX_REQUEST_GAS) gasLimit = MAX_REQUEST_GAS;

    // --- 3) симуляция выполнения ---
    try {
      await forwarder.callStatic.execute(request, signature, { gasLimit });
    } catch (simErr) {
      console.error("⚠️ Simulation failed:", simErr.message);
      return res.status(400).json({ success: false, error: "Execution simulation failed", details: simErr.message });
    }

    // --- 4) реальная отправка ---
    const tx = await forwarder.execute(request, signature, { gasLimit });
    const receipt = await tx.wait();

    console.log("✅ TX sent:", receipt.transactionHash);
    res.status(200).json({ success: true, txHash: receipt.transactionHash });
  } catch (err) {
    console.error("❌ Relayer error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// --- Проверка живости ---
app.get("/", (req, res) => {
  res.send("Relayer server is running ✅");
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`✅ Relayer listening on port ${PORT}`));
