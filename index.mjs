import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { GatewayClient } from "@circle-fin/x402-batching/client";

const DEFAULT_BASE_URL = "https://usesigillum.vercel.app";

main().catch((error) => {
  renderError(error);
});

async function main() {
  loadSigillumEnvFiles({
    fs,
    path,
    searchDirs: [process.cwd(), path.resolve(import.meta.dirname)],
  });

  const args = parseArgs(process.argv.slice(2));
  const agentName = readEnv("SIGILLUM_AGENT_NAME") ?? defaultAgentName(args.actionType);
  const client = createSigillumClient({
    agentName,
    baseUrl: normalizeBaseUrl(
      args.baseUrl ?? readEnv("SIGILLUM_BASE_URL", "X402_API_BASE_URL") ?? DEFAULT_BASE_URL,
    ),
    allowDemoConfirm: false,
  });

  const envelope = buildEnvelope(args, agentName);
  const quote = await client.quoteAction(envelope);

  if (args.command === "quote") {
    console.log(
      JSON.stringify(
        {
          phase: "quote",
          action_type: args.actionType,
          action_id: quote.action_id,
          quote_id: quote.quote_id,
          quoted_amount_usdc: quote.amount,
          currency: quote.currency,
          expires_at: quote.expires_at,
          inspected_units: quote.inspected_units,
          next_step: "inspect_requires_buyer_payment_credentials",
        },
        null,
        2,
      ),
    );
    return;
  }

  enforceQuoteBudget(quote.amount, args.maxQuoteAmountUsdc);

  const result = await client.inspectQuotedAction({
    envelope,
    quote,
    allowDemoConfirm: false,
  });

  console.log(
    JSON.stringify(
      {
        phase: "inspect",
        action_type: args.actionType,
        action_id: result.quote.action_id,
        quote_id: result.quote.quote_id,
        receipt_id: result.receipt.receipt_id,
        receipt_url: `${client.baseUrl}/receipts/${result.receipt.receipt_id}`,
        recommendation: result.receipt.recommendation,
        risk_score: result.receipt.score,
        agent_decision: result.agent_decision.agent_decision,
        external_agent_action: mapExternalAgentAction(result),
        payment_reference: result.payment.payment_reference ?? null,
        transaction_hash: result.payment.transaction_hash ?? null,
        paid_amount_usdc: result.receipt.paid_amount_usdc,
        inspected_units: result.receipt.inspected_units,
      },
      null,
      2,
    ),
  );
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== "quote" && command !== "inspect") {
    throw new ExternalStarterError(
      "usage",
      "Usage: node ./index.mjs <quote|inspect> [code-change|dependency-install|deploy-action] <input|--git-diff> [options]",
    );
  }

  const parsed = {
    command,
    actionType: "code_change",
    inputPath: undefined,
    useGitDiff: false,
    repoDir: process.cwd(),
    baseUrl: undefined,
    maxQuoteAmountUsdc:
      readEnv("SIGILLUM_MAX_QUOTE_AMOUNT_USDC", "SIGILLUM_MAX_QUOTE_USDC") ?? undefined,
  };

  let index = 0;
  if (rest[0] && normalizeActionType(rest[0])) {
    parsed.actionType = normalizeActionType(rest[0]);
    index = 1;
  }

  for (; index < rest.length; index += 1) {
    const token = rest[index];
    const next = rest[index + 1];

    if (token === "--git-diff") {
      parsed.useGitDiff = true;
      continue;
    }

    if (token === "--repo-dir") {
      if (!next) {
        throw new ExternalStarterError("usage", "Missing value for --repo-dir.");
      }
      parsed.repoDir = path.resolve(next);
      index += 1;
      continue;
    }

    if (token === "--base-url") {
      if (!next) {
        throw new ExternalStarterError("usage", "Missing value for --base-url.");
      }
      parsed.baseUrl = next;
      index += 1;
      continue;
    }

    if (token === "--max-quote-amount") {
      if (!next || !/^\d+(?:\.\d+)?$/.test(next)) {
        throw new ExternalStarterError(
          "usage",
          "--max-quote-amount must be a positive decimal string such as 0.000500.",
        );
      }
      parsed.maxQuoteAmountUsdc = next;
      index += 1;
      continue;
    }

    if (!token.startsWith("--") && !parsed.inputPath) {
      parsed.inputPath = token;
      continue;
    }

    throw new ExternalStarterError("usage", `Unexpected argument: ${token}`);
  }

  if (parsed.actionType === "code_change") {
    if (parsed.useGitDiff && parsed.inputPath) {
      throw new ExternalStarterError("usage", "Pass either a diff file path or --git-diff, not both.");
    }

    if (!parsed.useGitDiff && !parsed.inputPath) {
      throw new ExternalStarterError("usage", "Provide a diff file path or use --git-diff for code_change.");
    }
  } else if (!parsed.inputPath) {
    throw new ExternalStarterError(
      "usage",
      `Provide a JSON payload file for ${parsed.actionType}.`,
    );
  }

  return parsed;
}

function buildEnvelope(args, agentName) {
  if (args.actionType === "code_change") {
    const diff = readDiff(args);
    const metadata = readRepoMetadata(args.repoDir);
    return buildCodeChangeEnvelope(diff, agentName, metadata);
  }

  if (args.actionType === "dependency_install") {
    return buildDependencyInstallEnvelope(readJsonInput(args), agentName);
  }

  return buildDeployActionEnvelope(readJsonInput(args), agentName);
}

function readDiff(args) {
  if (args.useGitDiff) {
    return execGit(args.repoDir, ["diff", "--no-ext-diff", "--binary"], "No current git diff found.");
  }

  const diffPath = resolveInputPath(args.repoDir, args.inputPath);
  if (!fs.existsSync(diffPath)) {
    throw new ExternalStarterError("input", `Diff file not found: ${diffPath}`);
  }

  const diff = fs.readFileSync(diffPath, "utf8");
  if (!diff.trim()) {
    throw new ExternalStarterError("input", `Diff file is empty: ${diffPath}`);
  }

  return diff;
}

function readJsonInput(args) {
  const inputPath = resolveInputPath(args.repoDir, args.inputPath);
  if (!fs.existsSync(inputPath)) {
    throw new ExternalStarterError("input", `Payload file not found: ${inputPath}`);
  }

  try {
    return JSON.parse(fs.readFileSync(inputPath, "utf8"));
  } catch (error) {
    throw new ExternalStarterError(
      "input",
      `Payload file is not valid JSON: ${inputPath}`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function resolveInputPath(repoDir, inputPath) {
  return path.isAbsolute(inputPath) ? inputPath : path.resolve(repoDir, inputPath);
}

function readRepoMetadata(repoDir) {
  try {
    return {
      repo: path.basename(repoDir),
      branch: execGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]),
      commitSha: execGit(repoDir, ["rev-parse", "HEAD"]),
    };
  } catch {
    return {
      repo: path.basename(repoDir),
    };
  }
}

function execGit(repoDir, args, emptyMessage) {
  try {
    const output = execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

    if (!output && emptyMessage) {
      throw new ExternalStarterError("input", emptyMessage);
    }

    return output;
  } catch (error) {
    if (error instanceof ExternalStarterError) {
      throw error;
    }

    throw new ExternalStarterError(
      "input",
      `Unable to run git in ${repoDir}.`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function enforceQuoteBudget(amount, maxQuoteAmountUsdc) {
  if (!maxQuoteAmountUsdc) {
    return;
  }

  if (toMicroUsdc(amount) > toMicroUsdc(maxQuoteAmountUsdc)) {
    throw new ExternalStarterError(
      "budget",
      `Quote amount ${amount} USDC exceeds the configured maximum of ${maxQuoteAmountUsdc} USDC.`,
      "Raise SIGILLUM_MAX_QUOTE_AMOUNT_USDC, pass a higher --max-quote-amount value, or inspect a smaller change set.",
    );
  }
}

function mapExternalAgentAction(result) {
  if (
    result.receipt.recommendation === "block" ||
    result.agent_decision.agent_decision === "stop_merge"
  ) {
    return "block";
  }

  if (
    result.receipt.recommendation === "warn" ||
    result.agent_decision.agent_decision === "request_patch"
  ) {
    return "pause";
  }

  return "continue";
}

function createSigillumClient(options) {
  const baseUrl = normalizeBaseUrl(options.baseUrl);

  async function quoteAction(envelope) {
    const response = await postJson(`${baseUrl}/api/quote`, envelope);
    if (!response.ok) {
      throw new ExternalStarterError("quote", `Quote request failed with HTTP ${response.status}.`);
    }
    return await response.json();
  }

  async function inspectQuotedAction({
    envelope,
    quote,
    allowDemoConfirm = options.allowDemoConfirm ?? true,
  }) {
    const inspectUrl = `${baseUrl}/api/inspect`;
    const firstInspectResponse = await postJson(inspectUrl, {
      ...envelope,
      action_id: quote.action_id,
      quote_id: quote.quote_id,
    });

    if (firstInspectResponse.ok) {
      const result = await firstInspectResponse.json();
      return toInspectResult({
        quote,
        result,
        payment: {
          amount: quote.amount,
          mode: result.payment?.mode ?? "unknown",
          rail: result.payment?.rail ?? "unknown",
          payment_reference: result.payment?.payment_reference,
          transaction_hash: normalizeTransactionHash(result.payment?.transaction_hash),
          settlement_status: result.payment?.settlement_status ?? null,
          settlement_scope: result.payment?.settlement_scope ?? null,
          settlement_source: result.payment?.settlement_source ?? null,
          transaction_confirmed_at: result.payment?.transaction_confirmed_at ?? null,
          batch_reference: result.payment?.batch_reference ?? null,
        },
      });
    }

    const firstInspectBody = await safeJson(firstInspectResponse);
    if (firstInspectResponse.status !== 402) {
      throw new ExternalStarterError(
        "inspect",
        `Inspect request failed with HTTP ${firstInspectResponse.status}.`,
        readReason(firstInspectBody) ?? undefined,
      );
    }

    const declaredMode =
      readHeader(firstInspectResponse, "x-sigillum-payment-mode") ??
      readNestedString(firstInspectBody, "payment", "mode") ??
      "unknown";

    if (declaredMode === "demo") {
      if (!allowDemoConfirm) {
        throw new ExternalStarterError(
          "payment",
          "Server is in demo payment mode.",
          "Rerun with demo confirmation enabled or switch the server to x402 mode.",
        );
      }

      const demoResponse = await postJson(inspectUrl, {
        ...envelope,
        action_id: quote.action_id,
        quote_id: quote.quote_id,
        payment_confirmed: true,
        payment_proof: "external-agent-starter-demo-confirmation",
      });

      if (!demoResponse.ok) {
        const demoBody = await safeJson(demoResponse);
        throw new ExternalStarterError(
          "payment",
          `Demo payment confirmation failed with HTTP ${demoResponse.status}.`,
          readReason(demoBody) ?? undefined,
        );
      }

      const result = await demoResponse.json();
      return toInspectResult({
        quote,
        result,
        payment: {
          amount: quote.amount,
          mode: result.payment?.mode ?? "demo",
          rail: result.payment?.rail ?? "local-demo",
          payment_reference: result.payment?.payment_reference,
          transaction_hash: normalizeTransactionHash(result.payment?.transaction_hash),
          settlement_status: result.payment?.settlement_status ?? null,
          settlement_scope: result.payment?.settlement_scope ?? null,
          settlement_source: result.payment?.settlement_source ?? null,
          transaction_confirmed_at: result.payment?.transaction_confirmed_at ?? null,
          batch_reference: result.payment?.batch_reference ?? null,
          requirement: firstInspectBody?.payment,
        },
      });
    }

    const gateway = await createGatewayClientFromEnv();
    const autoDepositAmount = readEnv("X402_BUYER_AUTO_DEPOSIT_USDC");
    if (autoDepositAmount) {
      await gateway.deposit(autoDepositAmount);
    }

    try {
      const paidResult = await gateway.pay(inspectUrl, {
        method: "POST",
        body: {
          ...envelope,
          action_id: quote.action_id,
          quote_id: quote.quote_id,
        },
        headers: {
          "Content-Type": "application/json",
        },
      });

      return toInspectResult({
        quote,
        result: paidResult.data,
        payment: {
          amount: quote.amount,
          mode: paidResult.data.payment?.mode ?? "x402",
          rail: paidResult.data.payment?.rail ?? "x402",
          payment_reference: paidResult.data.payment?.payment_reference,
          transaction_hash:
            normalizeTransactionHash(paidResult.data.payment?.transaction_hash) ??
            normalizeTransactionHash(paidResult.transaction),
          settlement_status: paidResult.data.payment?.settlement_status ?? null,
          settlement_scope: paidResult.data.payment?.settlement_scope ?? null,
          settlement_source: paidResult.data.payment?.settlement_source ?? null,
          transaction_confirmed_at: paidResult.data.payment?.transaction_confirmed_at ?? null,
          batch_reference: paidResult.data.payment?.batch_reference ?? null,
          requirement: firstInspectBody?.payment,
        },
      });
    } catch (error) {
      if (isLowerNonceError(error)) {
        throw new ExternalStarterError(
          "payment",
          "x402 payment flow failed because the buyer wallet nonce is behind the network state.",
          "Your buyer wallet likely has a pending or recently submitted transaction. Wait for the previous Arc testnet transaction to settle, or use a fresh funded buyer key, then retry the same command.",
        );
      }

      throw new ExternalStarterError(
        "payment",
        "x402 payment flow failed.",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  return {
    baseUrl,
    quoteAction,
    inspectQuotedAction,
  };
}

async function createGatewayClientFromEnv() {
  const privateKey = readEnv("SIGILLUM_BUYER_PRIVATE_KEY", "X402_BUYER_PRIVATE_KEY");
  if (!privateKey) {
    throw new ExternalStarterError(
      "payment",
      "Buyer private key is required for the x402 payment flow.",
      "Set X402_BUYER_PRIVATE_KEY or SIGILLUM_BUYER_PRIVATE_KEY.",
    );
  }

  const chain = readEnv("SIGILLUM_BUYER_CHAIN", "X402_NETWORK") || "arcTestnet";
  const rpcUrl = readEnv("SIGILLUM_BUYER_RPC_URL", "X402_RPC_URL");

  return new GatewayClient({
    chain,
    privateKey,
    ...(rpcUrl ? { rpcUrl } : {}),
  });
}

function buildCodeChangeEnvelope(diff, agentName = "ExternalCodeChangeAgent", metadata) {
  return {
    agent: {
      name: agentName,
      type: "external-agent",
    },
    action_type: "code_change",
    action_input: {
      diff,
      ...(metadata?.repo ? { repo: metadata.repo } : {}),
      ...(metadata?.branch ? { branch: metadata.branch } : {}),
      ...(metadata?.commitSha ? { commit_sha: metadata.commitSha } : {}),
    },
  };
}

function buildDependencyInstallEnvelope(input, agentName = "ExternalDependencyInstallAgent") {
  return {
    agent: {
      name: agentName,
      type: "external-agent",
    },
    action_type: "dependency_install",
    action_input: input,
  };
}

function buildDeployActionEnvelope(input, agentName = "ExternalDeployActionAgent") {
  return {
    agent: {
      name: agentName,
      type: "external-agent",
    },
    action_type: "deploy_action",
    action_input: input,
  };
}

function loadSigillumEnvFiles({ fs, path, searchDirs }) {
  const directories = Array.from(
    new Set([...(searchDirs ?? []), process.cwd()].map((dir) => path.resolve(dir))),
  );

  for (const directory of directories) {
    for (const fileName of [".env.local", ".env"]) {
      const filePath = path.join(directory, fileName);
      if (!fs.existsSync(filePath)) {
        continue;
      }

      const contents = fs.readFileSync(filePath, "utf8");
      for (const line of contents.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) {
          continue;
        }

        const separator = trimmed.indexOf("=");
        if (separator <= 0) {
          continue;
        }

        const key = trimmed.slice(0, separator).trim();
        if (!key || process.env[key] !== undefined) {
          continue;
        }

        let value = trimmed.slice(separator + 1).trim();
        if (
          (value.startsWith("\"") && value.endsWith("\"")) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }

        process.env[key] = value;
      }
    }
  }
}

async function postJson(url, body) {
  try {
    return await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new ExternalStarterError(
      "runtime",
      `Could not reach the Sigillum API at ${url}.`,
      [
        "Check X402_API_BASE_URL or SIGILLUM_BASE_URL in .env or .env.local.",
        "If the URL is correct, make sure the hosted API is reachable.",
        `Underlying error: ${error instanceof Error ? error.message : String(error)}`,
      ].join(" "),
    );
  }
}

async function safeJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function toInspectResult({ quote, result, payment }) {
  return {
    quote,
    payment,
    receipt: result.receipt,
    agent_decision: result.agent_decision,
  };
}

function normalizeBaseUrl(value) {
  return value.replace(/\/+$/, "");
}

function toMicroUsdc(value) {
  const [whole = "0", fraction = ""] = value.split(".");
  return BigInt(whole) * 1_000_000n + BigInt((fraction + "000000").slice(0, 6));
}

function normalizeActionType(value) {
  const normalized = value.toLowerCase();
  if (normalized === "code-change" || normalized === "code_change") {
    return "code_change";
  }
  if (normalized === "dependency-install" || normalized === "dependency_install") {
    return "dependency_install";
  }
  if (normalized === "deploy-action" || normalized === "deploy_action") {
    return "deploy_action";
  }
  return undefined;
}

function defaultAgentName(actionType) {
  if (actionType === "dependency_install") {
    return "ExternalDependencyInstallAgent";
  }
  if (actionType === "deploy_action") {
    return "ExternalDeployActionAgent";
  }
  return "ExternalCodeChangeAgent";
}

function readHeader(response, name) {
  return response.headers.get(name);
}

function readReason(body) {
  if (!body || typeof body !== "object") {
    return undefined;
  }
  return body.reason ?? body.message ?? body.error ?? body.payment?.message;
}

function readNestedString(value, outerKey, innerKey) {
  if (!value?.[outerKey]) {
    return undefined;
  }
  const nestedValue = value[outerKey][innerKey];
  return typeof nestedValue === "string" ? nestedValue : undefined;
}

function normalizeTransactionHash(value) {
  return value && /^0x[a-fA-F0-9]{64}$/.test(value) ? value : undefined;
}

function isLowerNonceError(error) {
  return error instanceof Error
    ? error.message.toLowerCase().includes("nonce provided for the transaction is lower")
    : false;
}

function readEnv(...keys) {
  for (const key of keys) {
    const value = process.env[key]?.trim();
    if (value) {
      return value;
    }
  }
  return undefined;
}

function renderError(error) {
  if (error instanceof ExternalStarterError) {
    console.error(
      JSON.stringify(
        {
          phase: error.phase,
          summary: error.message,
          detail: error.detail ?? null,
        },
        null,
        2,
      ),
    );
    process.exitCode = 3;
    return;
  }

  console.error(
    JSON.stringify(
      {
        phase: "runtime",
        summary: error instanceof Error ? error.message : String(error),
        detail: null,
      },
      null,
      2,
    ),
  );
  process.exitCode = 3;
}

class ExternalStarterError extends Error {
  constructor(phase, summary, detail) {
    super(summary);
    this.name = "ExternalStarterError";
    this.phase = phase;
    this.detail = detail;
  }
}
