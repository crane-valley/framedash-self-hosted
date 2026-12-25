import { execFile, spawn } from "node:child_process";
import { readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv, promisify } from "node:util";
import { readKey, verifyBackup } from "./backup.mjs";
import { readHostConfig, withMaintenanceLock, writeDurable } from "./maintenance.mjs";

const run = promisify(execFile);
const backupName = /^framedash-backup-\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const installDirectory = dirname(fileURLToPath(import.meta.url));

export const backupStatePath = (dataDir) => `${dataDir}.backup-state.json`;

export function outcomeOf(exitCode, result) {
	if (!result?.backup) return "failed";
	if (result.restarted !== true || exitCode === 1) return "failed";
	return result.complete === true && exitCode === 0 ? "good" : "incomplete";
}

export function uploadOrder(files) {
	if (!files.includes("manifest.enc")) throw new Error("Backup has no manifest");
	return [...files.filter((name) => name !== "manifest.enc").sort(), "manifest.enc"];
}

// Beside the directory, not in it: verify and restore refuse a file the manifest does not name.
const uploadedSuffix = ".uploaded";
// The template's shortest BackupRetentionDays is 7, so an upload younger than this is still in the
// bucket; an older one may have expired, and its local copy may be the last.
const uploadTrustedMs = 3 * 24 * 3_600_000;

export async function removeLocalCopies(outputDir, { supersededBy, markedAfter = 0 } = {}) {
	const names = await readdir(outputDir).catch((error) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	const ids = new Set();
	const aged = [];
	for (const name of names) {
		const marked = name.endsWith(uploadedSuffix) ? name.slice(0, -uploadedSuffix.length) : "";
		if (backupName.test(marked))
			if ((await stat(join(outputDir, name))).mtimeMs >= markedAfter) ids.add(marked);
			else aged.push(marked);
		if (backupName.test(name) && supersededBy && name <= supersededBy) ids.add(name);
	}
	for (const id of ids) {
		await rm(join(outputDir, id), { recursive: true, force: true });
		// Last, so a run cut off mid-removal leaves the marker for the next run to finish.
		await rm(join(outputDir, `${id}${uploadedSuffix}`), { force: true });
	}
	return aged.filter((id) => !ids.has(id));
}

async function recentGoodId(readState, since) {
	try {
		const { id, lastGoodAt } = JSON.parse(await readState());
		return backupName.test(id) && Date.parse(lastGoodAt) >= since ? id : undefined;
	} catch {
		return undefined;
	}
}

export const lockedRemoval = (dataDir, log) => (outputDir, options) =>
	// An upgrade or restore may be reading a copy; a later run retries the cleanup.
	withMaintenanceLock(dataDir, "backup cleanup", () => removeLocalCopies(outputDir, options)).catch(
		(error) => log(`Local cleanup skipped: ${error.message}`),
	);

function runBackup(args, cwd) {
	return new Promise((done, fail) => {
		const child = spawn(process.execPath, args, { cwd, stdio: ["ignore", "pipe", "inherit"] });
		// systemd signals the whole unit, then reaps it when this main process exits, so leaving
		// early would kill backup.mjs before it restarts the services it stopped.
		const hold = () => {};
		const stopHolding = () => {
			process.off("SIGTERM", hold);
			process.off("SIGINT", hold);
		};
		process.on("SIGTERM", hold);
		process.on("SIGINT", hold);
		let stdout = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.once("error", (error) => {
			stopHolding();
			fail(error);
		});
		child.once("close", (exitCode) => {
			stopHolding();
			done({ exitCode, stdout });
		});
	});
}

async function writeState(dataDir, text) {
	const temporary = `${backupStatePath(dataDir)}.tmp`;
	await writeFile(temporary, text, { mode: 0o600 });
	await rename(temporary, backupStatePath(dataDir));
}

export async function nightlyBackup({
	config,
	createBackup,
	verify,
	upload,
	removeLocal = removeLocalCopies,
	listFiles = readdir,
	writeState,
	readState,
	now = () => new Date(),
	log = () => {},
}) {
	const markedAfter = now().getTime() - uploadTrustedMs;
	// An uploaded copy left behind would hold the free space create checks for, so on a disk sized
	// to the documented minimum no later run could start.
	const aged = await removeLocal(config.outputDir, {
		supersededBy: await recentGoodId(readState, markedAfter),
		markedAfter,
	});
	for (const kept of aged ?? [])
		log(`${kept} kept: uploaded over 3 days ago, so its bucket copy may have expired`);
	const { exitCode, result } = await createBackup();
	const outcome = outcomeOf(exitCode, result);
	if (outcome === "failed") throw new Error("The backup failed; see the service journal");
	await verify(result.backup);
	const id = result.backup.split(/[\\/]/).at(-1);
	for (const name of uploadOrder(await listFiles(result.backup)))
		await upload(join(result.backup, name), `${id}/${name}`);
	await writeDurable(`${result.backup}${uploadedSuffix}`, "");
	if (outcome === "incomplete") {
		log(`${id} uploaded but incomplete: queued events or dead letters remain`);
		await removeLocal(config.outputDir, { markedAfter });
		return 2;
	}
	await writeState(
		JSON.stringify({ lastGoodAt: now().toISOString(), id, release: result.release }),
	);
	log(`${id} uploaded`);
	// Only a good upload makes the unmarked older copies redundant.
	await removeLocal(config.outputDir, { supersededBy: id, markedAfter });
	return 0;
}

async function main() {
	const hostConfig = resolve(process.argv[2] ?? "/etc/framedash/host.json");
	const config = await readHostConfig(hostConfig);
	const settings = parseEnv(await readFile(config.configfile, "utf8"));
	const key = await readKey(config.keyFile);
	const exitCode = await nightlyBackup({
		config,
		createBackup: async () => {
			const args = [
				join(installDirectory, "backup.mjs"),
				"create",
				"--configfile",
				config.configfile,
				"--key-file",
				config.keyFile,
				"--output-dir",
				config.outputDir,
				"--",
				...config.composeArgs,
			];
			const finished = await runBackup(args, dirname(config.configfile));
			const line = finished.stdout.trim().split("\n").at(-1);
			return {
				exitCode: finished.exitCode,
				result: line ? JSON.parse(line) : null,
			};
		},
		verify: (path) => verifyBackup(path, key),
		upload: (path, objectKey) =>
			run("aws", [
				"s3",
				"cp",
				path,
				`s3://${config.backupBucket}/${objectKey}`,
				"--region",
				config.region,
				"--checksum-algorithm",
				"SHA256",
				"--only-show-errors",
			]),
		writeState: (text) => writeState(settings.DATA_DIR, text),
		readState: () => readFile(backupStatePath(settings.DATA_DIR), "utf8"),
		removeLocal: lockedRemoval(settings.DATA_DIR, console.log),
		log: console.log,
	});
	process.exitCode = exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error(`Nightly backup failed: ${error.message}`);
		process.exitCode = 1;
	});
}
