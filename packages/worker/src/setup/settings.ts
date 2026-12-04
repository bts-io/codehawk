import { z } from "zod";
import { applySetupForm, formFromSettings, SetupForm, SETTINGS_MAX_BYTES, SETTINGS_PATH } from "../../../shared/src/settings-file";
import { findSetupPull, upsertSetupPullRequest } from "../../../shared/src/setup-pr";
import { currentSession, mutation, nowSeconds, refuse, sessionStub } from "./app";
import type { SetupContext } from "./app";
import { mint, repositoryAccess, revokeInstallation } from "./repositories";
import { setupFetch } from "./github";
const repositorySchema = z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/).refine((s) => s.split("/").every((part) => part !== "." && part !== ".."));
const requestSchema = z.strictObject({ repository: repositorySchema, form: z.unknown() });
const COMMIT_MESSAGE = "chore(codehawk): update Code Hawk settings";
const PULL_BODY = "This pull request was opened from the Code Hawk setup page. It changes `.github/codehawk.json` only. Model keys are not part of this file: add them as Actions secrets as described in the [configuration reference](https://codehawk.app/docs/reference/config/). Review the change, then merge it to apply the settings.";
async function readFile(c: SetupContext, repository: string, token: string, defaultBranch: string) {
  const gh = { api: c.env.GITHUB_API_URL, token };
  const pull = await findSetupPull(gh, repository, defaultBranch);
  if (pull === "error") throw new Error();
  let ref = pull?.headSha;
  if (!ref) {
    const response = await setupFetch(gh.api, token, `/repos/${repository}/git/ref/heads/${defaultBranch.split("/").map(encodeURIComponent).join("/")}`);
    if (response.status !== 200) throw new Error();
    const data = await response.json<{ object: { sha: string } }>();
    ref = data.object?.sha;
    if (typeof ref !== "string" || !ref) throw new Error();
  }
  const res = await setupFetch(gh.api, token, `/repos/${repository}/contents/${SETTINGS_PATH}?ref=${encodeURIComponent(ref)}`);
  if (res.status === 404) return { current: undefined, text: null, pull, baseSha: ref, invalid: false };
  if (res.status !== 200) throw new Error();
  try {
    const body = await res.json<{ type: string; encoding: string; size: number; content: string }>();
    if (body.type !== "file" || body.encoding !== "base64" || !Number.isFinite(body.size) || body.size > SETTINGS_MAX_BYTES || typeof body.content !== "string" || body.content.length > SETTINGS_MAX_BYTES * 2) throw new Error();
    const encoded = body.content.replace(/\s/g, "");
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new Error();
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    if (bytes.length > SETTINGS_MAX_BYTES) throw new Error();
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { current: JSON.parse(text) as unknown, text, pull, baseSha: ref, invalid: false };
  } catch { return { current: undefined, text: null, pull, baseSha: ref, invalid: true }; }
}
export async function readSettings(c: SetupContext): Promise<Response> {
  const session = await currentSession(c);
  if (!session) return refuse(c, "signed_out");
  const parsed = repositorySchema.safeParse(c.req.query("repository"));
  if (!parsed.success) return refuse(c, "invalid_request");
  const repository = parsed.data;
  const access = await repositoryAccess(c, session, repository);
  if (access instanceof Response) return access;
  const token = await mint(c, access, "read");
  if (!token) return refuse(c, "github_error");
  try {
    const file = await readFile(c, repository, token, access.defaultBranch);
    const form = file.invalid ? { form: null, editable: false, locked_roles: [], reason: "invalid_file" } : formFromSettings(file.current);
    return c.json({ repository, source: file.pull ? "setup_pull" : "default_branch", pull_url: file.pull?.url ?? null, ...form });
  } finally { await revokeInstallation(c, token); }
}
export async function saveSettings(c: SetupContext): Promise<Response> {
  const mutationResult = await mutation(c);
  if (mutationResult instanceof Response) return mutationResult;
  const { session, body } = mutationResult;
  if (!session) return refuse(c, "signed_out");
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) return refuse(c, "invalid_request");
  const { repository, form } = parsed.data;
  const checkedForm = SetupForm.safeParse(form);
  if (!checkedForm.success) return refuse(c, "invalid_form", checkedForm.error.issues[0]?.path.join("."));
  if (!(await (await sessionStub(c.env, session.id)).stub.countSave({ now: nowSeconds() })).ok) return refuse(c, "setup_rate_limited");
  const access = await repositoryAccess(c, session, repository);
  if (access instanceof Response) return access;
  const readToken = await mint(c, access, "read");
  if (!readToken) return refuse(c, "github_error");
  let file: Awaited<ReturnType<typeof readFile>>;
  try { file = await readFile(c, repository, readToken, access.defaultBranch); }
  finally { await revokeInstallation(c, readToken); }
  if (file.invalid) return refuse(c, "file_not_editable");
  const applied = applySetupForm(file.current, form);
  if (!applied.ok) return refuse(c, applied.error === "not_an_object" ? "file_not_editable" : applied.error, applied.field);
  if (applied.text === file.text) return c.json({ pull_url: file.pull?.url ?? null, pull_number: file.pull?.number ?? null, created: false, changed: false });
  const files = [{ path: SETTINGS_PATH, content: applied.text }];
  const writeToken = await mint(c, access, "write");
  if (!writeToken) return refuse(c, "github_error");
  try {
    const result = await upsertSetupPullRequest({ api: c.env.GITHUB_API_URL, token: writeToken }, { repository, defaultBranch: access.defaultBranch, expectedBase: file.baseSha, files, commitMessage: COMMIT_MESSAGE, body: PULL_BODY });
    if (!result.ok) return refuse(c, result.error === "refused" || result.error === "rate_limited" || result.error === "setup_pull_open" ? "github_error" : result.error);
    return c.json({ pull_url: result.url, pull_number: result.number, created: result.created, changed: true });
  } finally { await revokeInstallation(c, writeToken); }
}
