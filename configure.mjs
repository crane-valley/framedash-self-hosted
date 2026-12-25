import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeBootstrapAdminEmail, resolveBootstrapNames } from "./bootstrap.mjs";
import { configSecretBytes } from "./config-secrets.mjs";

const valueOptions = new Set(
	[
		"region",
		"domain",
		"data-dir",
		"queue-url",
		"dlq-url",
		"bucket",
		"smtp-url",
		"email-from",
		"admin-email",
		"output",
		"admin-name",
		"workspace-name",
		"workspace-slug",
		"project-name",
		"sdk-api-key-name",
		"trusted-proxy-cidrs",
		"monthly-event-limit",
		"raw-retention-days",
	].map((name) => `--${name}`),
);
const options = new Map();
for (let i = 2; i < process.argv.length; i++) {
	const argument = process.argv[i];
	const equals = argument.indexOf("=");
	const name = equals > 0 ? argument.slice(0, equals) : argument;
	const value = process.argv[i + 1];
	if (equals < 0 && (name === "--local" || name === "--aws-test")) options.set(name, "true");
	else if (equals > 0 && valueOptions.has(name)) options.set(name, argument.slice(equals + 1));
	// A dash-prefixed value needs the equals form so a missing value cannot swallow the next flag.
	else if (valueOptions.has(name) && value && !value.startsWith("--"))
		options.set(name, process.argv[++i]);
	else throw new Error(`Invalid option: ${name}`);
}
const local = options.has("--local");
const awsTest = options.has("--aws-test");
if (local && awsTest) throw new Error("Choose one test environment");
const test = local || awsTest;
const required = (name, fallback) => {
	const value = options.get(`--${name}`) ?? fallback;
	if (!value || /['\r\n]/.test(value))
		throw new Error(`Provide --${name} without quotes or newlines`);
	return value;
};
// Web requires STARTTLS for smtp:// unless the URL says requireTLS=false (ADR 0047). No other
// parameter is accepted here, because nodemailer lets some of them (service) replace the host and
// port the operator reviewed.
// The same reading as apps/web/src/lib/notifications/smtp-url.ts, which web applies at startup
// and for every mail: a URL accepted here and refused there would install and then send nothing.
function acceptsSmtpHost(host) {
	const rooted = host.endsWith(".");
	const labels = (rooted ? host.slice(0, -1) : host).split(".");
	if (host.length > (rooted ? 254 : 253)) return false;
	if (!labels.every((label) => /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)))
		return false;
	if (!/^[0-9]+$/.test(labels.at(-1))) return true;
	return (
		!rooted &&
		labels.length === 4 &&
		labels.every((label) => /^(0|[1-9][0-9]{0,2})$/.test(label) && Number(label) <= 255)
	);
}
function acceptsSmtpAddress(address) {
	const portAt = address.lastIndexOf(":");
	const host = portAt === -1 ? address : address.slice(0, portAt);
	const portText = portAt === -1 ? "1" : address.slice(portAt + 1);
	if (!acceptsSmtpHost(host)) return false;
	const port = /^[0-9]{1,5}$/.test(portText) ? Number(portText) : 0;
	return port >= 1 && port <= 65535;
}
function acceptsSmtpUserinfo(userinfo) {
	if (userinfo.includes("@") || userinfo.includes("/")) return false;
	const colon = userinfo.indexOf(":");
	if (colon < 1 || colon === userinfo.length - 1) return false;
	try {
		decodeURIComponent(userinfo);
		return true;
	} catch {
		return false;
	}
}
function acceptsSmtpUrl(value) {
	const secure = value.startsWith("smtps://");
	if ((!secure && !value.startsWith("smtp://")) || /[\s#\\]/.test(value)) return false;
	const [location = "", ...queries] = value.slice(secure ? 8 : 7).split("?");
	const query = queries.join("?");
	if (queries.length > 0 && (secure || !["requireTLS=true", "requireTLS=false"].includes(query)))
		return false;
	const authority = location.endsWith("/") ? location.slice(0, -1) : location;
	const at = authority.lastIndexOf("@");
	return (
		acceptsSmtpAddress(authority.slice(at + 1)) &&
		(at === -1 || acceptsSmtpUserinfo(authority.slice(0, at)))
	);
}
const smtpUrl = (value) => {
	if (acceptsSmtpUrl(value)) return value;
	throw new Error(
		"--smtp-url must be smtps://HOST:465, or smtp://HOST:587, which requires STARTTLS. HOST is a DNS name or an IPv4 address, optionally after USER:PASSWORD@. Only for a relay that is plaintext on purpose, say so with smtp://HOST:25/?requireTLS=false. No other URL parameter is accepted here",
	);
};
const region = required("region", local ? "us-east-1" : undefined);
const domain = required("domain", test ? "localhost:8088" : undefined);
if (
	!test &&
	(domain.length > 253 ||
		!domain
			.split(".")
			.every(
				(label) => label.length <= 63 && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
			))
) {
	throw new Error("--domain must be a DNS name");
}
const trustedProxyCidrs = options.get("--trusted-proxy-cidrs")?.split(",");
if (trustedProxyCidrs) {
	if (test) throw new Error("--trusted-proxy-cidrs requires an HTTPS deployment domain");
	const octet = "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";
	const cidr = new RegExp(`^(?:${octet}[.]){3}${octet}/(?:[1-9]|[12][0-9]|3[0-2])$`);
	if (!trustedProxyCidrs.every((value) => cidr.test(value)))
		throw new Error("--trusted-proxy-cidrs must be comma-separated IPv4 CIDRs with prefixes 1-32");
}
const monthlyEventLimit = options.get("--monthly-event-limit");
if (
	monthlyEventLimit !== undefined &&
	(!/^[1-9][0-9]*$/.test(monthlyEventLimit) || Number(monthlyEventLimit) > 2_147_483_647)
) {
	throw new Error("--monthly-event-limit must be a positive integer up to 2147483647");
}
const rawRetentionDays = options.get("--raw-retention-days");
if (
	rawRetentionDays !== undefined &&
	(!/^[1-9][0-9]{0,3}$/.test(rawRetentionDays) || Number(rawRetentionDays) > 3650)
) {
	throw new Error("--raw-retention-days must be a whole number of days from 1 to 3650");
}
const here = dirname(fileURLToPath(import.meta.url));
const dataDirOption = required("data-dir", local ? resolve(here, ".data") : "/srv/framedash/data");
const dataDir =
	!local && posix.isAbsolute(dataDirOption)
		? posix.normalize(dataDirOption)
		: resolve(dataDirOption);
const seed = process.env.FRAMEDASH_CONFIG_SEED;
const secret = (label, size = 32, encoding = "hex") =>
	configSecretBytes(seed, label, size).toString(encoding);
const bootstrapNames = resolveBootstrapNames({
	ADMIN_NAME: options.get("--admin-name"),
	WORKSPACE_NAME: options.get("--workspace-name"),
	WORKSPACE_SLUG: options.get("--workspace-slug"),
	PROJECT_NAME: options.get("--project-name"),
	SDK_API_KEY_NAME: options.get("--sdk-api-key-name"),
});
for (const value of Object.values(bootstrapNames)) {
	if (value.includes("'")) throw new Error("Bootstrap configuration names must not contain quotes");
}
const clickhouseReadonlyPassword = secret("clickhouse-readonly-password");
const settings = {
	...bootstrapNames,
	DOMAIN: domain,
	APP_URL: `${test ? "http" : "https"}://${domain}`,
	AWS_REGION: region,
	SQS_QUEUE_URL: required(
		"queue-url",
		local ? `http://localstack:4566/queue/${region}/000000000000/framedash-events` : undefined,
	),
	SQS_DLQ_URL: required(
		"dlq-url",
		local ? `http://localstack:4566/queue/${region}/000000000000/framedash-dead-letter` : undefined,
	),
	S3_BUCKET_NAME: required("bucket", local ? "framedash-self-hosted-local" : undefined),
	SMTP_URL: smtpUrl(
		required("smtp-url", test ? "smtp://mailpit:1025/?requireTLS=false" : undefined),
	),
	EMAIL_FROM: required("email-from", test ? "Framedash <noreply@localhost>" : undefined),
	ADMIN_EMAIL: normalizeBootstrapAdminEmail(required("admin-email")),
	ADMIN_PASSWORD: secret("admin-password", 24, "base64url"),
	SDK_API_KEY: `fd_${secret("sdk-api-key", 16)}`,
	DATA_DIR: dataDir.replaceAll("\\", "/"),
	POSTGRES_PASSWORD: secret("postgres-password"),
	CLICKHOUSE_PASSWORD: secret("clickhouse-password"),
	CLICKHOUSE_READONLY_PASSWORD: clickhouseReadonlyPassword,
	CLICKHOUSE_READONLY_PASSWORD_SHA256: createHash("sha256")
		.update(clickhouseReadonlyPassword)
		.digest("hex"),
	REDIS_PASSWORD: secret("redis-password"),
	REDIS_REST_TOKEN: secret("redis-rest-token"),
	AUTH_SECRET: secret("auth-secret"),
	CRON_SECRET: secret("cron-secret"),
	HEALTH_PROBE_SECRET: secret("health-probe-secret"),
	AUDIT_LOG_HASH_SECRET: secret("audit-log-hash-secret"),
	ERASURE_SUPPRESSION_HASH_SECRET: secret("erasure-suppression-hash-secret"),
	PLAYER_ERASURE_ENCRYPTION_KEY: secret("player-erasure-encryption-key", 32, "base64"),
};
if (trustedProxyCidrs) settings.TRUSTED_PROXY_CIDRS = trustedProxyCidrs.join(" ");
if (monthlyEventLimit) settings.SELF_HOSTED_MONTHLY_EVENT_LIMIT = monthlyEventLimit;
if (rawRetentionDays) settings.SELF_HOSTED_RAW_RETENTION_DAYS = rawRetentionDays;
if (local) {
	settings.SQS_ENDPOINT = "http://localstack:4566";
	settings.S3_ENDPOINT = "http://localstack:4566";
	settings.S3_FORCE_PATH_STYLE = "true";
	settings.AWS_ACCESS_KEY_ID = secret("localstack-access-key-id", 10);
	settings.AWS_SECRET_ACCESS_KEY = secret("localstack-secret-access-key");
}
const target = resolve(required("output", resolve(here, local ? ".env.local" : ".env")));
mkdirSync(dirname(target), { recursive: true });
writeFileSync(
	target,
	`${Object.entries(settings)
		.map(([key, value]) => `${key}='${value}'`)
		.join("\n")}\n`,
	{ flag: "wx", mode: 0o600 },
);
console.log(
	`Created ${target}. Keep the configuration and privacy encryption keys in encrypted backups.`,
);
