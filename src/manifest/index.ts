import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { JobManifest, EpisodeManifest } from "./types.ts";

/** 两位补零的 episode 目录名 */
export function episodeSlug(index: number): string {
  return String(index).padStart(2, "0");
}

export function episodeDir({ out, index }: { out: string; index: number }): string {
  return join(out, "episodes", episodeSlug(index));
}

export async function readJob({ out }: { out: string }): Promise<JobManifest | null> {
  const path = join(out, "job.json");
  if (!existsSync(path)) return null;
  return JSON.parse(await readFile(path, "utf8")) as JobManifest;
}

export async function writeJob({ out, job }: { out: string; job: JobManifest }): Promise<void> {
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "job.json"), JSON.stringify(job, null, 2) + "\n", "utf8");
}

export async function readEpisode({
  out,
  index,
}: {
  out: string;
  index: number;
}): Promise<EpisodeManifest | null> {
  const path = join(episodeDir({ out, index }), "episode.json");
  if (!existsSync(path)) return null;
  return JSON.parse(await readFile(path, "utf8")) as EpisodeManifest;
}

export async function writeEpisode({
  out,
  episode,
}: {
  out: string;
  episode: EpisodeManifest;
}): Promise<void> {
  const dir = episodeDir({ out, index: episode.index });
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "episode.json"), JSON.stringify(episode, null, 2) + "\n", "utf8");
}
