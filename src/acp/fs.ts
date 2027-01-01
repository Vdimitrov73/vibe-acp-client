/**
 * Filesystem client methods: `fs/read_text_file` and `fs/write_text_file`
 * (docs/architecture.md 7.5, 9.1).
 *
 * Both handlers resolve through the project-root jail before touching disk.
 * Size caps bound what an untrusted agent can make the client load (1 MiB) or
 * write (5 MiB). Directories are always rejected; writes to missing files are
 * allowed only when the parent directory already exists.
 */

import { readFile, stat, writeFile } from "node:fs/promises";
import type {
  ReadTextFileRequest,
  ReadTextFileResponse,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from "@agentclientprotocol/sdk";
import { RequestError } from "@agentclientprotocol/sdk";
import {
  assertReadable,
  assertWritable,
  DIRECTORY_NOT_SUPPORTED_MESSAGE,
  FILE_NOT_FOUND_MESSAGE,
  INVALID_PARAMS,
  type RootSet,
} from "./path-guard.js";

export const DEFAULT_MAX_READ_BYTES = 1024 * 1024;
export const DEFAULT_MAX_WRITE_BYTES = 5 * 1024 * 1024;

export interface FsMethods {
  readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse>;
  writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse>;
}

export interface FsMethodsOptions {
  readonly rootSet: RootSet;
  readonly maxReadBytes?: number;
  readonly maxWriteBytes?: number;
}

export function createFsMethods(options: FsMethodsOptions): FsMethods {
  const maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  const maxWriteBytes = options.maxWriteBytes ?? DEFAULT_MAX_WRITE_BYTES;
  const { rootSet } = options;

  return {
    async readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse> {
      const path = await assertReadable(rootSet, params.path);
      const info = await stat(path).catch(() => null);
      if (info === null) throw new RequestError(INVALID_PARAMS, FILE_NOT_FOUND_MESSAGE);
      if (info.isDirectory()) {
        throw new RequestError(INVALID_PARAMS, DIRECTORY_NOT_SUPPORTED_MESSAGE);
      }
      if (!info.isFile()) throw new RequestError(INVALID_PARAMS, "not a regular file");
      if (info.size > maxReadBytes) {
        throw new RequestError(
          INVALID_PARAMS,
          `file exceeds the ${maxReadBytes} byte read limit`,
        );
      }
      const content = await readFile(path, "utf8");
      return { content };
    },

    async writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse> {
      if (Buffer.byteLength(params.content, "utf8") > maxWriteBytes) {
        throw new RequestError(
          INVALID_PARAMS,
          `content exceeds the ${maxWriteBytes} byte write limit`,
        );
      }
      const path = await assertWritable(rootSet, params.path);
      const info = await stat(path).catch(() => null);
      if (info !== null && info.isDirectory()) {
        throw new RequestError(INVALID_PARAMS, DIRECTORY_NOT_SUPPORTED_MESSAGE);
      }
      await writeFile(path, params.content, { encoding: "utf8" });
      return {};
    },
  };
}
