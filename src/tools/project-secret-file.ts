import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const MAX_SECRET_BYTES = 64 * 1024;
export const SECRET_NAME = "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$";
const validName = new RegExp(SECRET_NAME);

function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

async function privateDir(path: string) {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700)
    throw new Error("Unsafe secret directory");
}

export async function projectSecretFile(root: string, scope: string, name: string) {
  if (!validName.test(name) || !/^[a-f0-9]{64}$/.test(scope)) throw new Error("Invalid secret ID");
  const agent = await realpath(getAgentDir());
  const base = join(agent, "project-secrets");
  const location = relative(root, base);
  if (!isAbsolute(location) && location !== ".." && !location.startsWith(`..${sep}`))
    throw new Error("Secret storage must be outside the checkout");
  await privateDir(base);
  const dir = join(base, scope);
  await privateDir(dir);
  const path = join(dir, name);
  return {
    async read() {
      let file;
      try {
        file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        if (hasCode(error, "ENOENT")) return undefined;
        throw error;
      }
      try {
        const stat = await file.stat();
        if (
          !stat.isFile() ||
          stat.uid !== process.getuid?.() ||
          (stat.mode & 0o777) !== 0o600 ||
          stat.size > MAX_SECRET_BYTES
        )
          throw new Error("Unsafe secret file");
        return await file.readFile();
      } finally {
        await file.close();
      }
    },
    async save(value: string, replace: boolean) {
      const tmp = join(dir, `.partial-${randomUUID()}`);
      const file = await open(tmp, "wx", 0o600);
      try {
        try {
          await file.writeFile(value);
        } finally {
          await file.close();
        }
        if (replace) await rename(tmp, path);
        else {
          try {
            await link(tmp, path);
          } catch (error) {
            if (hasCode(error, "EEXIST")) return false;
            throw error;
          }
        }
        return true;
      } finally {
        await unlink(tmp).catch(error => {
          if (!hasCode(error, "ENOENT")) throw error;
        });
      }
    },
    async remove() {
      try {
        await unlink(path);
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
    },
  };
}
