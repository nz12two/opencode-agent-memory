#!/usr/bin/env bun
import { migrateMemoryStore } from "../src/migrate";

const args = new Set(process.argv.slice(2));
const dryRun = !args.has("--apply");
const projectDir = (() => {
  const i = process.argv.indexOf("--project");
  return i >= 0 ? process.argv[i + 1] : undefined;
})();
const globalDir = (() => {
  const i = process.argv.indexOf("--global-dir");
  return i >= 0 ? process.argv[i + 1] : undefined;
})();

const report = await migrateMemoryStore({ dryRun, projectDir, globalDir });
console.log(JSON.stringify({
  dryRun: report.dryRun,
  scanned: report.scanned,
  changed: report.changed,
  errors: report.errors,
  backupDir: report.backupDir,
  manifestPath: report.manifestPath,
  actions: report.actions.map(a => ({ scope: a.scope, label: a.label, status: a.status, reasons: a.reasons, file: a.file })),
}, null, 2));

if (report.errors > 0) process.exit(2);
if (dryRun) console.error("\nDRY-RUN: nada foi escrito. Use --apply para aplicar (com backup + manifesto).");
