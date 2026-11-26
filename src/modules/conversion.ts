import * as path from "node:path";
import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { ConversionOptions, SourcePreview, SourceRevision, Variable } from "../library/formats";
import { evalRString } from "./backend/embeddedR";

const argumentNames = new Set(["encoding", "recode", "harmonize", "chartonum", "OS", "embed",
    "version", "agency", "xmlang", "monolang", "IDNo", "URI", "subset"]);

function argumentsForR(options: ConversionOptions): string {
    return Object.entries(options).map(([name, value]) => {
        if (!argumentNames.has(name)) throw new Error("Unknown conversion option.");
        const literal = value === null ? "NULL" : typeof value === "boolean"
            ? (value ? "TRUE" : "FALSE") : JSON.stringify(value);
        return `, ${name} = ${literal}`;
    }).join("");
}

async function evaluate(command: string, returnResult: boolean) {
    const response = JSON.parse(await evalRString(
        `run_cmd(${JSON.stringify(command)}, return = ${returnResult ? "TRUE" : "FALSE"})`
    ));
    if (!response.ok) throw new Error(response.error || "R conversion failed.");
    return response.result;
}

export async function previewFile(source: string, options: ConversionOptions): Promise<Variable[]> {
    const variables = await evaluate(`dataset_metadata(utils::head(DDIwR::convert(${JSON.stringify(source)}, declared = FALSE, n_max = 10${argumentsForR(options)}), 10L))`, true);
    if (!Array.isArray(variables) || !variables.length) throw new Error("The source file contains no readable variables.");
    return variables;
}

export class SourceChangedError extends Error {
    constructor() { super("The source changed. Reopen it and review the variables before converting."); }
}

// Include the external data or catalog that DDIwR can read beside the primary file.
async function sourceSignature(source: string, externalCsv: boolean): Promise<string> {
    const { dir, name, ext } = path.parse(source);
    const extra = externalCsv ? ".csv" : ext.toLowerCase() === ".sas7bdat" ? ".sas7bcat" : undefined;
    const files = [source];
    if (extra) {
        const companion = (name + extra).toLowerCase();
        const matches = (await fs.readdir(dir)).filter(entry => entry.toLowerCase() === companion).sort();
        files.push(...matches.map(entry => path.join(dir, entry)));
    }
    return JSON.stringify(await Promise.all(files.map(async file => {
        const s = await fs.stat(file, { bigint: true });
        return [file, ...[s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String)];
    })));
}

async function checkSource(source: string, expected: SourceRevision) {
    const current = await sourceSignature(source, expected.externalCsv).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") throw new SourceChangedError();
        throw error;
    });
    if (current !== expected.signature) throw new SourceChangedError();
}

export async function previewSource(source: string, options: ConversionOptions): Promise<SourcePreview> {
    const primary = await sourceSignature(source, false);
    const externalCsv = path.extname(source).toLowerCase() === ".xml" &&
        Boolean(await evaluate(`uses_external_csv(${JSON.stringify(source)})`, true));
    const revision = { externalCsv, signature: externalCsv ? await sourceSignature(source, true) : primary };
    if (externalCsv) await checkSource(source, { signature: primary, externalCsv: false });
    const variables = await previewFile(source, options);
    await checkSource(source, revision);
    return { revision, variables };
}

export type ConfirmReplacement = (paths: string[], previousCsv?: string) => Promise<boolean | "remove-csv">;

function existingStat(file: string): Promise<BigIntStats | undefined> {
    return fs.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
    });
}

async function publishExclusive(staged: string, target: string) {
    try {
        await fs.link(staged, target);
    } catch (error) {
        if (!["ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV", "ENOSYS"].includes((error as NodeJS.ErrnoException).code || "")) throw error;
        // Some destination filesystems, including FAT volumes, cannot hard-link.
        await fs.copyFile(staged, target, constants.COPYFILE_EXCL);
    }
}

export async function convertFile(source: string, destination: string, options: ConversionOptions,
    confirm: ConfirmReplacement, expectedRevision?: SourceRevision): Promise<boolean> {
    if (!path.isAbsolute(destination) || !path.isAbsolute(source)) throw new Error("Choose an input and an output file.");
    if (expectedRevision !== undefined) await checkSource(source, expectedRevision);
    const parent = path.dirname(destination);
    const name = path.basename(destination);
    const work = await fs.mkdtemp(path.join(parent, ".statconverter-"));
    const staged = path.join(work, name);
    const backups = new Map<string, string>();
    const created: string[] = [];
    let preserveBackups = false;
    try {
        try {
            await evaluate(`export_dataset(${JSON.stringify(source)}, to = ${JSON.stringify(staged)}${argumentsForR(options)})`, false);
        } finally {
            if (expectedRevision) await checkSource(source, expectedRevision);
        }
        const files = await fs.readdir(work);
        if (!files.includes(name)) throw new Error("Conversion did not produce the requested file.");
        const existing = new Map<string, BigIntStats>();
        const input = await fs.stat(source, { bigint: true });
        for (const file of files) {
            if (!(await fs.lstat(path.join(work, file))).isFile()) throw new Error("Unexpected conversion output.");
            const target = path.join(parent, file);
            const stat = await existingStat(target);
            if (stat) {
                if (!stat.isFile()) throw new Error(`Cannot replace ${target}.`);
                if (stat.dev === input.dev && stat.ino === input.ino) throw new Error("Choose a destination different from the source file.");
                existing.set(target, stat);
            }
        }
        if (existing.size) {
            let previousCsv: string | undefined;
            let csvStat: BigIntStats | undefined;
            if (existing.has(path.join(parent, name)) && path.extname(name).toLowerCase() === ".xml" && options.embed !== false) {
                const companion = path.parse(name).name + ".csv";
                const csv = path.join(parent, companion);
                const stat = await existingStat(csv);
                if (stat?.isFile() && !(stat.dev === input.dev && stat.ino === input.ino) && !files.includes(companion) &&
                    await evaluate(`uses_external_csv(${JSON.stringify(destination)})`, true)) {
                    previousCsv = csv;
                    csvStat = stat;
                }
            }
            const decision = await confirm([...existing.keys()], previousCsv);
            if (!decision) return false;
            if (decision === "remove-csv" && previousCsv && csvStat) existing.set(previousCsv, csvStat);
            if (expectedRevision) await checkSource(source, expectedRevision);
        }
        // DDIwR writes the absolute output directory into the SAS setup file.
        const setup = path.basename(name, path.extname(name)) + ".sas";
        if (files.includes(setup)) {
            const script = path.join(work, setup);
            const content = await fs.readFile(script, "utf8");
            const sasPath = (s: string) => s.replace(/\\/g, "/").replace(/"/g, '""');
            await fs.writeFile(script, content.replace(/^libname datadir "[^\n]*";/m,
                () => `libname datadir "${sasPath(parent)}";`));
        }
        const backupDir = await fs.mkdtemp(path.join(work, ".backup-"));
        for (const [target, original] of existing) {
            const backup = path.join(backupDir, path.basename(target));
            await fs.rename(target, backup);
            backups.set(target, backup);
            const current = await fs.lstat(backup, { bigint: true });
            if (current.dev !== original.dev || current.ino !== original.ino ||
                current.size !== original.size || current.mtimeNs !== original.mtimeNs) {
                throw new Error(`The destination changed during conversion. Please try again: ${target}`);
            }
        }
        for (const file of files) {
            const target = path.join(parent, file);
            // Exclusive creation also protects files that appeared after confirmation.
            await publishExclusive(path.join(work, file), target);
            created.push(target);
        }
        return true;
    } catch (error) {
        try {
            for (const target of created) await fs.unlink(target);
            for (const [target, backup] of backups) {
                await publishExclusive(backup, target);
            }
        } catch {
            preserveBackups = true;
            throw new Error(`Could not restore all output files. Recovery copies are in ${work}.`);
        }
        throw error;
    } finally {
        if (!preserveBackups) await fs.rm(work, { recursive: true, force: true });
    }
}
