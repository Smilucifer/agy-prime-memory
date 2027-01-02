#!/usr/bin/env node
// Offline PM-J1 joint recovery CLI. Never discovers default home config or live hosts.
import fs from 'node:fs';
import { fail } from '../src/core-store.mjs';
import { parseProject } from '../src/project-wire.mjs';
import {
  ackJointRecovery,
  abortJointRecovery,
  commitJointRecovery,
  createFileHostAdapter,
  freezeJointRecovery,
  inspectJointRecovery,
  stageJointRecovery,
  verifyJointRecovery,
} from '../src/project-recovery.mjs';

function parseArgs(argv) {
  const positional = [];
  let excludedPath = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--excluded') {
      excludedPath = argv[++i];
      if (!excludedPath) fail('invalid_arguments', 400);
    } else if (arg.startsWith('-')) {
      fail('invalid_arguments', 400);
    } else {
      positional.push(arg);
    }
  }
  return { positional, excludedPath };
}

function loadExcluded(excludedPath) {
  if (!excludedPath) return [];
  const parsed = parseProject(fs.readFileSync(excludedPath));
  if (!Array.isArray(parsed) || parsed.some(v => typeof v !== 'string' || !v.trim())) {
    fail('invalid_excluded_workspaces', 400);
  }
  return parsed;
}

function readProofFile(proofPath) {
  if (!proofPath) fail('missing_host_proof', 400);
  let st;
  try {
    st = fs.lstatSync(proofPath);
  } catch {
    fail('missing_host_proof', 400);
  }
  if (st.isSymbolicLink() || !st.isFile()) fail('untrusted_proof_location', 403);
  return parseProject(fs.readFileSync(proofPath));
}

function loadTrustAdapter(trustDir) {
  if (!trustDir) fail('invalid_host_adapter', 400);
  let st;
  try {
    st = fs.lstatSync(trustDir);
  } catch {
    fail('invalid_host_adapter', 400);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) fail('untrusted_proof_location', 403);
  return createFileHostAdapter({ trustDir });
}

function writeExclusiveJson(filePath, data) {
  const fd = fs.openSync(filePath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function run() {
  const { positional, excludedPath } = parseArgs(process.argv.slice(2));
  const [action, ...args] = positional;
  const excludedWorkspaces = loadExcluded(excludedPath);

  if (action === 'freeze') {
    const [sourceDir, outFile] = args;
    if (!sourceDir || args.length > 2) fail('usage_project_recovery', 400);
    if (outFile && fs.existsSync(outFile)) fail('target_exists', 409);
    const challenge = freezeJointRecovery(sourceDir, { excludedWorkspaces });
    if (outFile) writeExclusiveJson(outFile, challenge);
    return challenge;
  }

  if (action === 'verify') {
    const [sourceDir, snapshotDir, proofPath, trustDir] = args;
    if (!sourceDir || !snapshotDir || !proofPath || !trustDir || args.length !== 4) {
      fail('usage_project_recovery', 400);
    }
    const hostProof = readProofFile(proofPath);
    const hostAdapter = loadTrustAdapter(trustDir);
    return verifyJointRecovery({
      sourceDir,
      snapshotDir,
      hostProof,
      hostAdapter,
      proofPath,
      excludedWorkspaces,
    });
  }

  if (action === 'stage') {
    const [sourceDir, snapshotDir, destinationDir, proofPath, trustDir] = args;
    if (!sourceDir || !snapshotDir || !destinationDir || !proofPath || !trustDir || args.length !== 5) {
      fail('usage_project_recovery', 400);
    }
    const hostProof = readProofFile(proofPath);
    const hostAdapter = loadTrustAdapter(trustDir);
    return stageJointRecovery({
      sourceDir,
      snapshotDir,
      destinationDir,
      hostProof,
      hostAdapter,
      proofPath,
      excludedWorkspaces,
    });
  }

  if (action === 'commit') {
    const [sourceDir, destinationDir, recoveryId, proofPath, trustDir] = args;
    if (!sourceDir || !destinationDir || !recoveryId || !proofPath || !trustDir || args.length !== 5) {
      fail('usage_project_recovery', 400);
    }
    const hostProof = readProofFile(proofPath);
    const hostAdapter = loadTrustAdapter(trustDir);
    return commitJointRecovery({
      sourceDir,
      destinationDir,
      recoveryId,
      hostProof,
      hostAdapter,
      proofPath,
      excludedWorkspaces,
    });
  }

  if (action === 'ack') {
    const [sourceDir, destinationDir, recoveryId, trustDir] = args;
    if (!sourceDir || !destinationDir || !recoveryId || !trustDir || args.length !== 4) {
      fail('usage_project_recovery', 400);
    }
    const hostAdapter = loadTrustAdapter(trustDir);
    return ackJointRecovery({
      sourceDir,
      destinationDir,
      recoveryId,
      hostAdapter,
    });
  }

  if (action === 'abort') {
    const [sourceDir, recoveryId] = args;
    if (!sourceDir || args.length > 2) fail('usage_project_recovery', 400);
    return abortJointRecovery({ sourceDir, recoveryId });
  }

  if (action === 'status') {
    const [sourceDir, destinationDir] = args;
    if (!sourceDir || args.length > 2) fail('usage_project_recovery', 400);
    return inspectJointRecovery({ sourceDir, destinationDir });
  }

  fail('usage_project_recovery', 400);
}

try {
  process.stdout.write(JSON.stringify(await run(), null, 2) + '\n');
} catch (err) {
  const code = err?.code || (err?.statusCode ? err.message : err instanceof SyntaxError ? 'invalid_json' : 'project_recovery_failed');
  const payload = { error: code };
  if (err?.details && typeof err.details === 'object' && !Array.isArray(err.details)) {
    Object.assign(payload, err.details);
  }
  process.stderr.write(JSON.stringify(payload) + '\n');
  process.exitCode = 1;
}
