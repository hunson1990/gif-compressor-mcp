#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import gifsiclePath from 'gifsicle';
import * as z from 'zod/v4';

const VERSION = '0.1.0';
const MAX_BATCH_FILES = 20;

type Preset = 'best' | 'balanced' | 'smallest';

type CompressionOptions = {
  preset: Preset;
  lossy?: number;
  colors?: number;
  scale?: number;
  optimize?: number;
  targetMb?: number;
  overwrite?: boolean;
};

type GifInspection = {
  input_path: string;
  size_bytes: number;
  size_mb: number;
  width: number | null;
  height: number | null;
  frame_count: number | null;
  animated: boolean | null;
};

type CompressionResult = GifInspection & {
  output_path: string;
  original_bytes: number;
  compressed_bytes: number;
  saved_bytes: number;
  saved_percent: number;
  target_mb: number | null;
  target_reached: boolean | null;
  settings: {
    preset: Preset;
    lossy: number;
    colors: number;
    scale: number;
    optimize: number;
  };
};

const presetSchema = z.enum(['best', 'balanced', 'smallest']);

const compressionInputSchema = {
  input_path: z.string().min(1).describe('Absolute or working-directory-relative path to a GIF file.'),
  output_path: z
    .string()
    .min(1)
    .optional()
    .describe('Optional output GIF path. Defaults to <name>-compressed.gif beside the input.'),
  preset: presetSchema.default('balanced').describe('Compression preset.'),
  target_mb: z
    .number()
    .positive()
    .max(100)
    .optional()
    .describe('Optional target size in MB. The server progressively strengthens compression.'),
  lossy: z.number().int().min(0).max(200).optional().describe('Gifsicle lossy level from 0 to 200.'),
  colors: z.number().int().min(2).max(256).optional().describe('Palette size from 2 to 256 colors.'),
  scale: z.number().min(0.1).max(1).optional().describe('Image scale from 0.1 to 1.'),
  optimize: z.number().int().min(1).max(3).optional().describe('Gifsicle optimization level from 1 to 3.'),
  overwrite: z.boolean().default(false).describe('Allow replacing an existing output file. The input is never overwritten.'),
};

const inspectionOutputSchema = {
  input_path: z.string(),
  size_bytes: z.number().int(),
  size_mb: z.number(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  frame_count: z.number().int().nullable(),
  animated: z.boolean().nullable(),
};

const compressionOutputSchema = {
  ...inspectionOutputSchema,
  output_path: z.string(),
  original_bytes: z.number().int(),
  compressed_bytes: z.number().int(),
  saved_bytes: z.number().int(),
  saved_percent: z.number(),
  target_mb: z.number().nullable(),
  target_reached: z.boolean().nullable(),
  settings: z.object({
    preset: presetSchema,
    lossy: z.number().int(),
    colors: z.number().int(),
    scale: z.number(),
    optimize: z.number().int(),
  }),
};

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function resolvePath(filePath: string): string {
  return path.resolve(process.cwd(), filePath);
}

async function validateGif(inputPath: string): Promise<void> {
  const inputStat = await stat(inputPath);
  if (!inputStat.isFile()) {
    throw new Error(`Input is not a file: ${inputPath}`);
  }

  const file = await open(inputPath, 'r');
  const header = Buffer.alloc(6);
  await file.read(header, 0, 6, 0);
  await file.close();
  const signature = header.toString('ascii');
  if (signature !== 'GIF87a' && signature !== 'GIF89a') {
    throw new Error(`Input is not a valid GIF file: ${inputPath}`);
  }
}

function runGifsicle(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(gifsiclePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(stderr.trim() || `Gifsicle exited with code ${code}`));
      }
    });
  });
}

async function inspectGif(inputFile: string): Promise<GifInspection> {
  const inputPath = resolvePath(inputFile);
  await validateGif(inputPath);
  const fileStat = await stat(inputPath);
  const { stdout, stderr } = await runGifsicle(['--info', inputPath]);
  const info = `${stdout}\n${stderr}`;
  const dimensions = info.match(/logical screen\s+(\d+)x(\d+)/i) ?? info.match(/(\d+)x(\d+)/);
  const frameMatch = info.match(/\b(\d+)\s+images?\b/i);
  const frameCount = frameMatch ? Number(frameMatch[1]) : null;

  return {
    input_path: inputPath,
    size_bytes: fileStat.size,
    size_mb: round(fileStat.size / 1024 / 1024, 3),
    width: dimensions ? Number(dimensions[1]) : null,
    height: dimensions ? Number(dimensions[2]) : null,
    frame_count: frameCount,
    animated: frameCount === null ? null : frameCount > 1,
  };
}

function settingsFor(options: CompressionOptions) {
  const presets: Record<Preset, { lossy: number; colors: number; scale: number; optimize: number }> = {
    best: { lossy: 20, colors: 256, scale: 1, optimize: 3 },
    balanced: { lossy: 60, colors: 192, scale: 1, optimize: 3 },
    smallest: { lossy: 120, colors: 128, scale: 0.75, optimize: 3 },
  };
  return {
    ...presets[options.preset],
    ...(options.lossy === undefined ? {} : { lossy: options.lossy }),
    ...(options.colors === undefined ? {} : { colors: options.colors }),
    ...(options.scale === undefined ? {} : { scale: options.scale }),
    ...(options.optimize === undefined ? {} : { optimize: options.optimize }),
  };
}

async function compressOnce(
  inputPath: string,
  outputPath: string,
  settings: { lossy: number; colors: number; scale: number; optimize: number }
): Promise<number> {
  const args = [
    `--optimize=${settings.optimize}`,
    `--lossy=${settings.lossy}`,
    `--colors=${settings.colors}`,
  ];
  if (settings.scale !== 1) {
    args.push(`--scale=${settings.scale}`);
  }
  args.push('--output', outputPath, inputPath);
  await runGifsicle(args);
  return (await stat(outputPath)).size;
}

async function compressGif(
  inputFile: string,
  outputFile: string | undefined,
  options: CompressionOptions
): Promise<CompressionResult> {
  const inspection = await inspectGif(inputFile);
  const inputPath = inspection.input_path;
  const parsed = path.parse(inputPath);
  const outputPath = resolvePath(
    outputFile ?? path.join(parsed.dir, `${parsed.name}-compressed.gif`)
  );

  if (inputPath === outputPath) {
    throw new Error('output_path must not overwrite input_path.');
  }
  if (path.extname(outputPath).toLowerCase() !== '.gif') {
    throw new Error('output_path must end in .gif.');
  }

  try {
    await stat(outputPath);
    if (!options.overwrite) {
      throw new Error(`Output already exists: ${outputPath}. Set overwrite to true to replace it.`);
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
  }

  await mkdir(path.dirname(outputPath), { recursive: true });
  const targetBytes = options.targetMb ? Math.floor(options.targetMb * 1024 * 1024) : null;
  let settings = settingsFor(options);
  let bestSettings = settings;
  let bestPath = '';
  let bestSize = Number.POSITIVE_INFINITY;
  const temporaryPaths: string[] = [];
  const maxAttempts = targetBytes ? 8 : 1;

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const candidatePath = `${outputPath}.${randomUUID()}.tmp.gif`;
      temporaryPaths.push(candidatePath);
      const candidateSize = await compressOnce(inputPath, candidatePath, settings);

      if (candidateSize < bestSize) {
        bestSize = candidateSize;
        bestPath = candidatePath;
        bestSettings = settings;
      }
      if (!targetBytes || candidateSize <= targetBytes) {
        break;
      }

      settings = {
        optimize: 3,
        lossy: Math.min(200, settings.lossy + 25),
        colors: Math.max(32, Math.round(settings.colors * 0.8)),
        scale: Math.max(0.35, round(settings.scale * 0.88, 2)),
      };
    }

    if (!bestPath) {
      throw new Error('Gifsicle did not produce an output file.');
    }
    if (options.overwrite) {
      await rm(outputPath, { force: true });
    }
    await rename(bestPath, outputPath);
    temporaryPaths.splice(temporaryPaths.indexOf(bestPath), 1);
  } finally {
    await Promise.all(temporaryPaths.map((temporaryPath) => rm(temporaryPath, { force: true })));
  }

  const compressedBytes = (await stat(outputPath)).size;
  const savedBytes = inspection.size_bytes - compressedBytes;
  return {
    ...inspection,
    output_path: outputPath,
    original_bytes: inspection.size_bytes,
    compressed_bytes: compressedBytes,
    saved_bytes: savedBytes,
    saved_percent: round((savedBytes / inspection.size_bytes) * 100),
    target_mb: options.targetMb ?? null,
    target_reached: targetBytes === null ? null : compressedBytes <= targetBytes,
    settings: {
      preset: options.preset,
      ...bestSettings,
    },
  };
}

function successResult(structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
  };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: 'text' as const, text: message }],
    isError: true,
  };
}

const server = new McpServer({
  name: 'gif-compressor',
  title: 'GIF Compressor',
  version: VERSION,
  websiteUrl: 'https://gifcompressor.cc/mcp',
});

server.registerTool(
  'inspect_gif',
  {
    title: 'Inspect GIF',
    description: 'Inspect a local GIF file and return its size, dimensions, frame count, and animation status.',
    inputSchema: {
      input_path: z.string().min(1).describe('Absolute or working-directory-relative path to a GIF file.'),
    },
    outputSchema: inspectionOutputSchema,
  },
  async ({ input_path }) => {
    try {
      return successResult(await inspectGif(input_path));
    } catch (error) {
      return errorResult(error);
    }
  }
);

server.registerTool(
  'compress_gif',
  {
    title: 'Compress GIF',
    description: 'Compress a local GIF privately with Gifsicle. Supports presets, custom settings, and a target size.',
    inputSchema: compressionInputSchema,
    outputSchema: compressionOutputSchema,
  },
  async ({ input_path, output_path, preset, target_mb, lossy, colors, scale, optimize, overwrite }) => {
    try {
      const result = await compressGif(input_path, output_path, {
        preset,
        targetMb: target_mb,
        lossy,
        colors,
        scale,
        optimize,
        overwrite,
      });
      return successResult(result);
    } catch (error) {
      return errorResult(error);
    }
  }
);

server.registerTool(
  'batch_compress_gifs',
  {
    title: 'Batch Compress GIFs',
    description: `Compress up to ${MAX_BATCH_FILES} local GIF files into an output directory.`,
    inputSchema: {
      input_paths: z.array(z.string().min(1)).min(1).max(MAX_BATCH_FILES),
      output_directory: z.string().min(1),
      preset: presetSchema.default('balanced'),
      target_mb: z.number().positive().max(100).optional(),
      overwrite: z.boolean().default(false),
    },
    outputSchema: {
      output_directory: z.string(),
      succeeded: z.number().int(),
      failed: z.number().int(),
      results: z.array(z.object(compressionOutputSchema)),
      errors: z.array(z.object({ input_path: z.string(), error: z.string() })),
    },
  },
  async ({ input_paths, output_directory, preset, target_mb, overwrite }) => {
    const outputDirectory = resolvePath(output_directory);
    const results: CompressionResult[] = [];
    const errors: Array<{ input_path: string; error: string }> = [];

    await mkdir(outputDirectory, { recursive: true });
    for (const [index, inputPath] of input_paths.entries()) {
      try {
        const parsed = path.parse(resolvePath(inputPath));
        const outputPath = path.join(outputDirectory, `${parsed.name}-${index + 1}-compressed.gif`);
        results.push(
          await compressGif(inputPath, outputPath, {
            preset,
            targetMb: target_mb,
            overwrite,
          })
        );
      } catch (error) {
        errors.push({
          input_path: inputPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return successResult({
      output_directory: outputDirectory,
      succeeded: results.length,
      failed: errors.length,
      results,
      errors,
    });
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`GIF Compressor MCP ${VERSION} running on stdio`);
}

main().catch((error) => {
  console.error('GIF Compressor MCP failed:', error);
  process.exit(1);
});
