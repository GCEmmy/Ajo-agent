import { initiateDeveloperControlledWalletsClient } from "@circle-fin/developer-controlled-wallets";
import dotenv from "dotenv";
dotenv.config();

const client = initiateDeveloperControlledWalletsClient({
  apiKey:       process.env.CIRCLE_API_KEY!,
  entitySecret: process.env.CIRCLE_ENTITY_SECRET!,
});

const CONTRACT = process.env.AJO_CONTRACT_ADDRESS!;
const USDC     = "0x3600000000000000000000000000000000000000";
const WALLET_1 = "6709266a-3b5c-51db-805a-8879c1e12505";
const WALLET_2 = "f3533ffb-2c88-5fba-bd2f-b0772db4dc54";
const AGENT    = "0xc7c43433c8b13d6fc7a0d96574d05526ce34db18";

async function main() {
  console.log("Creating group...");
  const create = await client.createContractExecutionTransaction({
    walletId:             WALLET_1,
    contractAddress:      CONTRACT,
    abiFunctionSignature: "createGroup(address,address,uint256,uint256,uint256)",
    abiParameters:        [USDC, AGENT, "10000000", "2", "1"],
    fee: { type: "level", config: { feeLevel: "MEDIUM" } } as any,
  });
  console.log("Group created:", create.data?.id);

  await new Promise(r => setTimeout(r, 3000));

  console.log("Joining group...");
  const join = await client.createContractExecutionTransaction({
    walletId:             WALLET_2,
    contractAddress:      CONTRACT,
    abiFunctionSignature: "joinGroup(uint256)",
    abiParameters:        ["1"],
    fee: { type: "level", config: { feeLevel: "MEDIUM" } } as any,
  });
  console.log("Joined:", join.data?.id);
}

main().catch(console.error);