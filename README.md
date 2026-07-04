# External Autonomous-Agent Starter

This repo is the smallest outside-agent integration surface for Sigillum.

It proves the real hosted flow:

`quote -> HTTP 402 -> x402 payment -> inspect -> receipt -> decision`

Supported action types:

- `code_change`
- `dependency_install`
- `deploy_action`

## What this starter is for

Use this when you want to test Sigillum from outside the main app repo and without touching dashboard, Supabase, Drizzle, or internal cron code.

It uses the hosted Sigillum API by default:

- [https://usesigillum.vercel.app](https://usesigillum.vercel.app)

## Setup

1. Clone this repo.
2. Copy `.env.example` to `.env`.
3. Install dependencies:

```bash
npm install
```

Minimum envs:

```env
SIGILLUM_BASE_URL=https://usesigillum.vercel.app
X402_NETWORK=arcTestnet
X402_RPC_URL=https://rpc.testnet.arc.network
X402_BUYER_PRIVATE_KEY=0x...
```

Important:

- `quote` works without `X402_BUYER_PRIVATE_KEY`
- `inspect` requires `X402_BUYER_PRIVATE_KEY`
- `SIGILLUM_MAX_QUOTE_AMOUNT_USDC` is optional and can block spend before payment

## Usage

Quote a sample code-change diff:

```bash
npm run quote:sample:code-change
```

Inspect a sample code-change diff:

```bash
npm run inspect:sample:code-change
```

Quote a sample dependency install payload:

```bash
npm run quote:sample:dependency-install
```

Inspect a sample dependency install payload:

```bash
npm run inspect:sample:dependency-install
```

Quote a sample deploy action payload:

```bash
npm run quote:sample:deploy-action
```

Inspect a sample deploy action payload:

```bash
npm run inspect:sample:deploy-action
```

Quote the current git diff from another repo:

```bash
node ./index.mjs quote code-change --git-diff --repo-dir C:\path\to\repo
```

Inspect the current git diff from another repo:

```bash
node ./index.mjs inspect code-change --git-diff --repo-dir C:\path\to\repo
```

Inspect a real dependency install payload file:

```bash
node ./index.mjs inspect dependency-install C:\path\to\dependency-install.json
```

Inspect a real deploy action payload file:

```bash
node ./index.mjs inspect deploy-action C:\path\to\deploy-action.json
```

## Output shape

`inspect` returns machine-usable JSON with fields such as:

- `action_id`
- `quote_id`
- `receipt_id`
- `receipt_url`
- `recommendation`
- `risk_score`
- `agent_decision`
- `external_agent_action`
- `payment_reference`
- `transaction_hash`
- `paid_amount_usdc`

`external_agent_action` is the generic outside-agent result:

- `continue`
- `pause`
- `block`

## Verification

After a successful inspect:

1. Open the returned `receipt_url`
2. Confirm the receipt is persisted
3. Open [https://usesigillum.vercel.app/dashboard](https://usesigillum.vercel.app/dashboard)
4. Confirm the same action appears in live persisted activity

This starter uses the real hosted Sigillum path. It does not write directly to Sigillum's database.
