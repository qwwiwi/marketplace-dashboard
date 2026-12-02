// Generates every secret of the Supabase stack env file (deploy/.env.example, lines
// marked GENERATED). Key formats follow the upstream scripts docker/utils/generate-keys.sh
// and add-new-auth-keys.sh (supabase commit fb118a9). No secret input, no argv secrets.
//
// Usage: node - <output-file> <gen-stack-secrets.cjs
// Writes KEY=value lines to <output-file>, created new with mode 600 (fails if it exists).
// Prints NOTHING: when it runs in a container, stdout would end up in the Docker log.
"use strict";
const crypto = require("crypto");
const fs = require("fs");

const outPath = process.argv[2];
if (!outPath) {
  process.stderr.write("usage: node - <output-file> <gen-stack-secrets.cjs\n");
  process.exit(2);
}

const hex = (bytes) => crypto.randomBytes(bytes).toString("hex");
const b64url = (s) => Buffer.from(s).toString("base64url");

const jwtSecret = hex(32);
const iat = Math.floor(Date.now() / 1000);
const exp = iat + 5 * 365 * 24 * 3600; // 5 years, as upstream

function signHS256(payload) {
  const data = `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url(JSON.stringify(payload))}`;
  const sig = crypto.createHmac("sha256", jwtSecret).update(data).digest("base64url");
  return `${data}.${sig}`;
}

const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = privateKey.export({ format: "jwk" });
const kid = crypto.randomUUID();
const octKey = { kty: "oct", k: b64url(jwtSecret), alg: "HS256" };

function signES256(payload) {
  const data = `${b64url(JSON.stringify({ alg: "ES256", typ: "JWT", kid }))}.${b64url(JSON.stringify(payload))}`;
  const sig = crypto.sign("SHA256", Buffer.from(data), { key: privateKey, dsaEncoding: "ieee-p1363" })
    .toString("base64url");
  return `${data}.${sig}`;
}

// JSON array of signing JWKs for Auth (EC private + legacy symmetric)
const signingKeys = [
  { kty: "EC", kid, use: "sig", key_ops: ["sign", "verify"], alg: "ES256", ext: true,
    crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d },
  octKey,
];
// JWKS for verification by PostgREST (EC public + legacy symmetric)
const publicJwks = { keys: [
  { kty: "EC", kid, use: "sig", key_ops: ["verify"], alg: "ES256", ext: true,
    crv: jwk.crv, x: jwk.x, y: jwk.y },
  octKey,
] };

const out = {
  POSTGRES_PASSWORD: hex(32),
  // Own passwords of the service roles: a leak from auth or rest is not the superuser.
  AUTH_ADMIN_DB_PASSWORD: hex(32),
  AUTHENTICATOR_DB_PASSWORD: hex(32),
  JWT_SECRET: jwtSecret,
  ANON_KEY: signHS256({ role: "anon", iss: "supabase", iat, exp }),
  SERVICE_ROLE_KEY: signHS256({ role: "service_role", iss: "supabase", iat, exp }),
  JWT_KEYS: JSON.stringify(signingKeys),
  JWT_JWKS: JSON.stringify(publicJwks),
  ANON_KEY_ASYMMETRIC: signES256({ role: "anon", iss: "supabase", iat, exp }),
  SERVICE_ROLE_KEY_ASYMMETRIC: signES256({ role: "service_role", iss: "supabase", iat, exp }),
  DASHBOARD_PASSWORD: hex(24),
  PG_META_CRYPTO_KEY: hex(32),
};
const text = Object.entries(out).map(([k, v]) => `${k}=${v}\n`).join("");
// flag "wx": never overwrite; mode 0o600 on creation.
fs.writeFileSync(outPath, text, { mode: 0o600, flag: "wx" });
