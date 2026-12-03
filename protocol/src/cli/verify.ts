import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { getAddress, isAddress, type Hex } from "viem";
import type { JobView } from "../shared/api.ts";
import { probeJobsAbi, publicClient, readJob } from "../shared/chain.ts";
import { checkHook, DEFAULT_RPC, type HookReport } from "../shared/hookcheck.ts";
import { forgeBin, forgeInstalled, run } from "../shared/forge.ts";
import { compareBytecode, compareRerun, PROBE_JOBS, verifyHookCheck, verifyJobSpec, type Finding, type SignedHookCheck } from "../shared/verify.ts";
import { api, clientFor } from "./client.ts";
import { REPO_ROOT } from "./config.ts";
import { publicRepo } from "./workspace.ts";
import { printJson } from "./format.ts";
import { bold, dim, fail, hot, task } from "./ui.ts";

const SITE = process.env.PROBE_SITE_URL ?? "https://probecli.com";

const USAGE = "Usage: probe verify job <job> | probe verify hook <address> [--rerun] [--rpc <url>] | probe verify contract [--rpc <url>]  (all take --json)";

function printFindings(findings: Finding[]) {
  console.log("");
  for (const f of findings) {
    console.log(`${f.ok ? dim("✓") : hot("×")} ${f.ok ? f.title : hot(f.title)}`);
    console.log(`  ${dim(f.detail)}`);
  }
  console.log("");
  const failed = findings.filter((f) => !f.ok).length;
  console.log(failed ? `${hot("×")} ${bold(`${failed} of ${findings.length} did not hold`)}` : `${dim("✓")} ${bold(`All ${findings.length} held`)}`);
  if (failed) process.exitCode = 1;
}

/** probe verify job <job>: the spec the verifier serves is the one whose hash was stored at funding. */
async function verifyJob(slug: string, json: boolean) {
  const job = await api<JobView>(`/jobs/${slug}`);
  const onchain = await readJob(clientFor(job), job.chain.contract, BigInt(job.chain.jobId));
  const { computed, findings } = verifyJobSpec(job, onchain.specHash);
  if (json) {
    printJson({ job: slug, jobId: job.chain.jobId, contract: job.chain.contract, computed, verifier: job.specHash, onchain: onchain.specHash, findings });
    if (findings.some((f) => !f.ok)) process.exitCode = 1;
    return;
  }
  console.log(`${bold("probe verify job")} ${slug} ${dim(`job #${job.chain.jobId} on chain ${job.chain.chainId}`)}`);
  printFindings(findings);
  console.log(dim("  The scope and rules you work under cannot have changed since the job was funded."));
}

/** probe verify hook <address>: the published check was signed by an approved verifier over these exact results. */
async function verifyHook(address: string, json: boolean, rpc: string, rerun: boolean) {
  if (!isAddress(address)) fail(USAGE);
  const hook = getAddress(address);
  const published = await api<SignedHookCheck & { createdAt: number }>(`/hooks/${hook}`).catch((e: Error) =>
    fail(/not found|404|not been checked/i.test(e.message) ? `No published check for ${hook}. Publish one with: probe check ${hook} --publish` : e.message),
  );
  const report = published.report as HookReport;
  const contract = PROBE_JOBS[report.chainId];
  if (!contract) fail(`No ProbeJobs deployment known for chain ${report.chainId}.`);
  const client = publicClient(rpc, report.chainId);
  const approved = (signer: `0x${string}`) =>
    client.readContract({ address: contract, abi: probeJobsAbi, functionName: "approvedVerifier", args: [signer] }) as Promise<boolean>;
  const findings = json ? await verifyHookCheck(published, approved) : await task("Checking the signature and the signer", () => verifyHookCheck(published, approved), () => "done");
  if (rerun) {
    const at = Number(report.block).toLocaleString("en-US");
    const run = () => checkHook(client, hook, { chainId: report.chainId, block: BigInt(report.block) }).catch((e: Error) => e);
    const mine = json ? await run() : await task(`Rerunning the checks at block ${at}`, run, (r) => (r instanceof Error ? "could not run" : `${r.checks.length} checks`));
    if (mine instanceof Error) {
      const pruned = /historical state|missing trie node|state.*not available|header not found/i.test(mine.message);
      findings.push({
        ok: false,
        title: "Rerunning the checks at the same block gives the same results",
        detail: pruned
          ? `${rpc} no longer has the state for block ${at}. Rerun against an archive RPC: --rpc <url>`
          : `the rerun failed: ${mine.message.split("\n")[0]}`,
      });
    } else findings.push(compareRerun(report, mine));
  }
  if (json) {
    printJson({ hook, block: report.block, chainId: report.chainId, signer: published.signer, findings });
    if (findings.some((f) => !f.ok)) process.exitCode = 1;
    return;
  }
  console.log(`${dim("  hook")} ${hook} ${dim(`at block ${Number(report.block).toLocaleString("en-US")}, ${report.summary.passed} of ${report.summary.total} checks passed`)}`);
  printFindings(findings);
  if (!rerun) console.log(dim(`  Rerun the checks too: probe verify hook ${hook} --rerun`));
  console.log(dim(`  ${SITE}/hooks/${hook}`));
}

const MAINNET = 4663;

/** The ProbeJobs sources: this checkout when the CLI runs from one, otherwise the public repository. */
async function contractsDir(): Promise<string> {
  const local = join(REPO_ROOT, "contracts");
  if (existsSync(join(local, "src", "ProbeJobs.sol"))) return local;
  return join(await publicRepo(), "contracts");
}

/** probe verify contract: the code at the ProbeJobs address is the contract built from the public source. */
async function verifyContract(json: boolean, rpc: string) {
  if (!(await forgeInstalled())) fail("forge not found. Install Foundry from https://getfoundry.sh, then rerun.");
  const address = PROBE_JOBS[MAINNET];
  const build = async () => {
    const dir = await contractsDir();
    const r = await run(forgeBin(), ["build", "--force", "--silent"], { cwd: dir, timeoutMs: 600_000, env: process.env });
    if (r.code !== 0) throw new Error(`forge build failed: ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ")}`);
    const artifact = JSON.parse(readFileSync(join(dir, "out", "ProbeJobs.sol", "ProbeJobs.json"), "utf8"));
    return artifact.deployedBytecode.object as Hex;
  };
  const fetchCode = async () => ((await publicClient(rpc, MAINNET).getCode({ address })) ?? "0x") as Hex;
  const built = json ? await build() : await task("Building ProbeJobs from the public source", build, (c) => `${((c.length - 2) / 2).toLocaleString("en-US")} bytes`);
  const onchain = json ? await fetchCode() : await task("Reading the deployed code", fetchCode, (c) => `${((c.length - 2) / 2).toLocaleString("en-US")} bytes`);
  const findings = compareBytecode(built, onchain, address);
  const v = (await run(forgeBin(), ["--version"], { cwd: process.cwd(), env: process.env })).stdout.match(/\d+\.\d+\.\d+/)?.[0];
  const forge = v ? `Foundry v${v}` : "Foundry";
  if (json) {
    printJson({ contract: address, chainId: MAINNET, forge, findings });
    if (findings.some((f) => !f.ok)) process.exitCode = 1;
    return;
  }
  console.log(`${bold("probe verify contract")} ${address} ${dim(`on chain ${MAINNET}, built with ${forge}`)}`);
  printFindings(findings);
  console.log(dim("  The contract that holds job budgets is the code in the public repository."));
}

export async function verify(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: "boolean", default: false }, rpc: { type: "string" }, rerun: { type: "boolean", default: false } },
  });
  const [kind, target] = positionals;
  const rpc = values.rpc ?? process.env.PROBE_RPC_URL ?? DEFAULT_RPC;
  if (kind === "contract") return verifyContract(values.json, rpc);
  if (!kind || !target) fail(USAGE);
  if (kind === "job") return verifyJob(target, values.json);
  if (kind === "hook") return verifyHook(target, values.json, rpc, values.rerun);
  fail(USAGE);
}

type HookListing = { hook: string; block: string; flags: string[]; summary: HookReport["summary"]; checkedAt: number };

/** probe hooks: hooks with a published, signed check, newest first. */
export async function hooks(args: string[]) {
  const { values } = parseArgs({ args, options: { json: { type: "boolean", default: false } } });
  const list = await api<HookListing[]>("/hooks");
  if (values.json) return printJson(list);
  if (!list.length) return console.log(dim("No published hook checks yet. Publish one with: probe check <hook> --publish"));
  for (const h of list) {
    const s = h.summary;
    const line = s.failed ? hot(`${s.failed} failed`) : `${s.passed} of ${s.total} passed${s.warnings ? `, ${s.warnings} warning${s.warnings === 1 ? "" : "s"}` : ""}`;
    console.log(`${s.failed ? hot("×") : dim("✓")} ${h.hook}  ${line}  ${dim(`block ${Number(h.block).toLocaleString("en-US")}`)}`);
  }
  console.log(dim(`\n  ${list.length} published. Check one's signature: probe verify hook <address>`));
}
