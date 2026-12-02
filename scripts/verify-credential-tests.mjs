/**
 * Triggers n8n's "Test" button for the Actual Budget API credential, the same call the UI makes
 * (POST /rest/credentials/test), for the password and API key methods. A wrong API key must be
 * rejected. Prints one JSON line per check and exits non-zero on the first unexpected result.
 *
 * Env: N8N_URL (default http://localhost:5678), ACTUAL_URL_IN_N8N (how n8n reaches Actual),
 * ACTUAL_TEST_PASS, ACTUAL_TEST_API_KEY.
 */
const n8n = process.env.N8N_URL || "http://localhost:5678";
const url = process.env.ACTUAL_URL_IN_N8N || "http://actual:5006";
const password = process.env.ACTUAL_TEST_PASS || "test-password";
const apiKey = process.env.ACTUAL_TEST_API_KEY;
if (!apiKey) throw new Error("ACTUAL_TEST_API_KEY is required");

const owner = {
  email: "e2e@example.com",
  firstName: "E2E",
  lastName: "Owner",
  password: "E2e-Test-Pass1",
};

let cookie = "";
async function call(path, body) {
  const res = await fetch(`${n8n}/rest/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie && { Cookie: cookie }) },
    body: JSON.stringify(body),
  });
  const set = res.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map((c) => c.split(";")[0]).join("; ");
  const text = await res.text();
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${text}`);
  return JSON.parse(text).data;
}

// /healthz answers before the REST API does ("n8n is starting up").
for (let attempt = 0; ; attempt++) {
  const res = await fetch(`${n8n}/rest/settings`).catch(() => null);
  if (res?.ok && !(await res.clone().text()).includes("starting up")) break;
  if (attempt >= 60) throw new Error("n8n REST API did not become ready");
  await new Promise((resolve) => setTimeout(resolve, 1000));
}

await call("owner/setup", owner);
await call("login", { emailOrLdapLoginId: owner.email, password: owner.password });

const checks = [
  { name: "password", data: { authMethod: "password", password }, expect: "OK" },
  { name: "legacy credential without authMethod", data: { password }, expect: "OK" },
  { name: "api key", data: { authMethod: "apiKey", apiKey }, expect: "OK" },
  { name: "wrong password", data: { authMethod: "password", password: "nope" }, expect: "Error" },
  { name: "empty api key", data: { authMethod: "apiKey", apiKey: "" }, expect: "Error" },
  { name: "empty password", data: { authMethod: "password", password: "" }, expect: "Error" },
  {
    name: "wrong api key",
    data: { authMethod: "apiKey", apiKey: "actual_" + "A".repeat(43) },
    expect: "Error",
  },
];

let failed = false;
for (const check of checks) {
  // n8n only tests credentials that exist, so save each one first.
  const credential = { name: check.name, type: "actualBudgetApi", data: { url, ...check.data } };
  const saved = await call("credentials", credential);
  const result = await call("credentials/test", { credentials: { id: saved.id, ...credential } });
  const ok = result.status === check.expect;
  failed ||= !ok;
  console.log(JSON.stringify({ check: check.name, expected: check.expect, ...result, ok }));
}
process.exit(failed ? 1 : 0);
