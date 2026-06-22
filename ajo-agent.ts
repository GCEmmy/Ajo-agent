// ============================================================
//  Ajo Autonomous Disbursement Agent
//  Monitors active groups on ARC testnet and triggers payouts
//  when all members have paid or round deadline has passed.
//
//  Stack:
//  - Circle developer-controlled wallets (transaction signing)
//  - ethers.js (contract reads)
//  - Node.js / TypeScript
// ============================================================

import { initiateDeveloperControlledWalletsClient } from "@circle-fin/developer-controlled-wallets";
import { ethers } from "ethers";
import dotenv from "dotenv";

dotenv.config();

// ============================================================
//  Config
// ============================================================

const REQUIRED_ENV = [
  "CIRCLE_API_KEY",
  "CIRCLE_ENTITY_SECRET",
  "RPC_URL",
  "AJO_CONTRACT_ADDRESS",
  "AGENT_WALLET_ID",
];

for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
}

const CONFIG = {
  apiKey:          process.env.CIRCLE_API_KEY!,
  entitySecret:    process.env.CIRCLE_ENTITY_SECRET!,
  rpcUrl:          process.env.RPC_URL!,
  contractAddress: process.env.AJO_CONTRACT_ADDRESS!,
  agentWalletId:   process.env.AGENT_WALLET_ID!,
  pollIntervalMs:  Number(process.env.POLL_INTERVAL_MS ?? 60_000), // default 60s
  maxGasFee:       process.env.MAX_GAS_FEE ?? "0.01",
  priorityFee:     process.env.PRIORITY_FEE ?? "0.001",
};

// ============================================================
//  ABI — only what the agent needs
// ============================================================

const AJO_ABI = [
  // Read group count
  "function groupCount() view returns (uint256)",

  // Read group info
  "function getGroupInfo(uint256 _gid) view returns (address admin, address agent, address token, uint256 contributionAmount, uint256 memberCount, uint256 currentMemberCount, uint256 currentRound, uint256 roundDeadline, uint256 paidCountThisRound, uint256 balance, uint256 penaltyVault, uint8 status)",

  // Check deadline
  "function isDeadlinePassed(uint256 _gid) view returns (bool)",

  // Trigger payout
  "function triggerPayout(uint256 _gid) external",

  // Events to monitor
  "event PayoutSent(uint256 indexed groupId, uint256 indexed round, address indexed recipient, uint256 netAmount)",
  "event GroupCompleted(uint256 indexed groupId, uint256 totalRounds, uint256 penaltyVaultRemaining)",
  "event ContributionMade(uint256 indexed groupId, uint256 indexed round, address indexed member, uint256 amount)",
];

// GroupStatus enum values
const GroupStatus = {
  Pending:   0,
  Active:    1,
  Completed: 2,
  Cancelled: 3,
} as const;

// ============================================================
//  Clients
// ============================================================

const circleClient = initiateDeveloperControlledWalletsClient({
  apiKey:       CONFIG.apiKey,
  entitySecret: CONFIG.entitySecret,
});

const provider = new ethers.JsonRpcProvider(CONFIG.rpcUrl);
const contract = new ethers.Contract(CONFIG.contractAddress, AJO_ABI, provider);

// ============================================================
//  Logging
// ============================================================

function log(level: "INFO" | "WARN" | "ERROR", message: string, data?: unknown) {
  const timestamp = new Date().toISOString();
  const prefix    = `[${timestamp}] [${level}]`;
  if (data) {
    console.log(`${prefix} ${message}`, JSON.stringify(data, null, 2));
  } else {
    console.log(`${prefix} ${message}`);
  }
}

// ============================================================
//  State tracking — prevent duplicate payout calls
// ============================================================

// Key: `${groupId}-${round}` → true if payout already triggered
const payoutAttempted = new Map<string, boolean>();

function payoutKey(groupId: number, round: number): string {
  return `${groupId}-${round}`;
}

// ============================================================
//  Core: trigger payout via Circle developer-controlled wallet
// ============================================================

async function triggerPayout(groupId: number, round: number, reason: string): Promise<void> {
  const key = payoutKey(groupId, round);

  if (payoutAttempted.get(key)) {
    log("INFO", `Payout already attempted for group ${groupId} round ${round} — skipping`);
    return;
  }

  payoutAttempted.set(key, true);

  log("INFO", `Triggering payout — group ${groupId}, round ${round}, reason: ${reason}`);

  try {
    const response = await circleClient.createContractExecutionTransaction({
      walletId:             CONFIG.agentWalletId,
      contractAddress:      CONFIG.contractAddress,
      abiFunctionSignature: "triggerPayout(uint256)",
      abiParameters:        [groupId.toString()],
      fee: {
        type: "level",
        feeLevel: "MEDIUM",
      } as any,
    });

    const txId = response.data?.id;
    log("INFO", `Payout transaction submitted — group ${groupId} round ${round}`, { txId });

  } catch (error: unknown) {
    // Clear the attempted flag so it retries next poll cycle
    payoutAttempted.delete(key);

    const message = error instanceof Error ? error.message : String(error);
    log("ERROR", `Payout failed — group ${groupId} round ${round}: ${message}`);
  }
}

// ============================================================
//  Core: check a single group
// ============================================================

async function checkGroup(groupId: number): Promise<void> {
  let info: Awaited<ReturnType<typeof contract.getGroupInfo>>;

  try {
    info = await contract.getGroupInfo(groupId);
  } catch (error) {
    log("WARN", `Failed to read group ${groupId}`, error);
    return;
  }

  const status            = Number(info.status);
  const paidCountThisRound = Number(info.paidCountThisRound);
  const memberCount       = Number(info.memberCount);
  const roundDeadline     = Number(info.roundDeadline);
  const currentRound      = Number(info.currentRound);

  // Only process active groups
  if (status !== GroupStatus.Active) return;

  const nowSeconds    = Math.floor(Date.now() / 1000);
  const allPaid       = paidCountThisRound === memberCount;
  const deadlinePassed = nowSeconds > roundDeadline;

  log("INFO", `Group ${groupId} status`, {
    round: currentRound,
    paidCount: paidCountThisRound,
    memberCount,
    allPaid,
    deadlinePassed,
    deadlineIn: deadlinePassed ? "passed" : `${roundDeadline - nowSeconds}s`,
  });

  if (allPaid) {
    await triggerPayout(groupId, currentRound, "all members paid");
    return;
  }

  if (deadlinePassed && paidCountThisRound > 0) {
    await triggerPayout(groupId, currentRound, "deadline passed with partial payments");
    return;
  }

  if (deadlinePassed && paidCountThisRound === 0) {
    log("WARN", `Group ${groupId} deadline passed with zero contributions — skipping payout`);
  }
}

// ============================================================
//  Core: scan all groups
// ============================================================

async function scanAllGroups(): Promise<void> {
  let totalGroups: bigint;

  try {
    totalGroups = await contract.groupCount();
  } catch (error) {
    log("ERROR", "Failed to read groupCount", error);
    return;
  }

  const count = Number(totalGroups);
  log("INFO", `Scanning ${count} group(s)`);

  // Check all groups concurrently
  const checks = Array.from({ length: count }, (_, i) => checkGroup(i + 1));
  await Promise.allSettled(checks);
}

// ============================================================
//  Event listeners — react instantly instead of waiting for poll
// ============================================================

function setupEventListeners(): void {
  // When a contribution is made, immediately check if all members have now paid
  contract.on("ContributionMade", async (groupId: bigint, round: bigint) => {
    log("INFO", `ContributionMade event — group ${groupId} round ${round}`);
    await checkGroup(Number(groupId));
  });

  contract.on("PayoutSent", (groupId: bigint, round: bigint, recipient: string, amount: bigint) => {
    log("INFO", `PayoutSent — group ${groupId} round ${round}`, {
      recipient,
      amount: ethers.formatUnits(amount, 6) + " USDC",
    });
    // Clear attempted flag for next round
    payoutAttempted.delete(payoutKey(Number(groupId), Number(round)));
  });

  contract.on("GroupCompleted", (groupId: bigint, totalRounds: bigint) => {
    log("INFO", `GroupCompleted — group ${groupId} after ${totalRounds} rounds`);
  });

  log("INFO", "Event listeners active");
}

// ============================================================
//  Health check — verify agent wallet and contract are reachable
// ============================================================

async function healthCheck(): Promise<void> {
  log("INFO", "Running health check...");

  // Check RPC connectivity
  const blockNumber = await provider.getBlockNumber();
  log("INFO", `Connected to ARC testnet — block ${blockNumber}`);

  // Check contract is deployed
  const code = await provider.getCode(CONFIG.contractAddress);
  if (code === "0x") {
    throw new Error(`No contract found at ${CONFIG.contractAddress}`);
  }
  log("INFO", `Contract verified at ${CONFIG.contractAddress}`);

  // Check agent wallet exists
  const walletResponse = await circleClient.getWallet({ id: CONFIG.agentWalletId });
  const wallet = walletResponse.data?.wallet;
  if (!wallet) {
    throw new Error(`Agent wallet ${CONFIG.agentWalletId} not found`);
  }
  log("INFO", `Agent wallet verified`, {
    id:      wallet.id,
    address: wallet.address,
    state:   wallet.state,
  });

  log("INFO", "Health check passed");
}

// ============================================================
//  Main loop
// ============================================================

async function main(): Promise<void> {
  log("INFO", "Ajo Agent starting...", {
    contract:      CONFIG.contractAddress,
    agentWallet:   CONFIG.agentWalletId,
    pollInterval:  `${CONFIG.pollIntervalMs / 1000}s`,
  });

  // Health check before starting
  await healthCheck();

  // Set up event listeners for instant response
  setupEventListeners();

  // Initial scan
  await scanAllGroups();

  // Poll loop
  log("INFO", `Polling every ${CONFIG.pollIntervalMs / 1000}s`);

  setInterval(async () => {
    try {
      await scanAllGroups();
    } catch (error) {
      log("ERROR", "Poll cycle failed", error);
    }
  }, CONFIG.pollIntervalMs);
}

// ============================================================
//  Start
// ============================================================

main().catch((error) => {
  log("ERROR", "Agent crashed", error);
  process.exit(1);
});