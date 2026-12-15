import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calibrateWakeWeights, parseCalibrationJsonl } from '../src/group/calibration.js';

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const entryPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isMainModule()) {
  const inputPath = process.argv[2];
  if (!inputPath) {
    console.error('用法: node dist/scripts/calibrate-wake.mjs <samples.jsonl>');
    process.exit(1);
  }
  const content = await readFile(inputPath, 'utf8');
  const samples = parseCalibrationJsonl(content);
  const result = calibrateWakeWeights(samples);
  console.log(JSON.stringify({
    chatting: {weights: result.weights, bias: result.bias},
    metrics: result.metrics,
  }, null, 2));
}
