#!/usr/bin/env node
// Writes cores-data.json: every project of the buildbot's GitLab groups with
// its latest pipeline (on the default branch, else on any ref) and that
// pipeline's jobs, as cores.html reads them live. A GitHub Action runs this
// on a schedule, so the page can show the table at once and only go to
// GitLab when asked to (the live path takes minutes anonymously: a few
// requests per core, and many 429s). Uses GITLAB_TOKEN when set.
//
//   node tools/cores-snapshot.mjs [out.json]

import { writeFileSync } from 'node:fs';

const GITLAB_URL = 'https://git.libretro.com';
const GROUPS = ['libretro', 'internal-cores'];
const token = process.env.GITLAB_TOKEN || '';
const out = process.argv[2] || 'cores-data.json';

async function rest(path) {
  const headers = token ? { 'PRIVATE-TOKEN': token } : {};
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(`${GITLAB_URL}/api/v4/${path}`, { headers });
    } catch (e) {
      if (attempt < 6) { await new Promise(r => setTimeout(r, 5000 * (attempt + 1))); continue; }
      throw e;
    }
    if ((response.status === 429 || response.status >= 500) && attempt < 8) {
      const wait = Number(response.headers.get('Retry-After')) || 5 * (attempt + 1);
      await new Promise(r => setTimeout(r, wait * 1000));
      continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`);
    return { data: await response.json(), next: response.headers.get('X-Next-Page') };
  }
}

async function restAll(path) {
  const sep = path.includes('?') ? '&' : '?';
  let items = [], page = '1';
  while (page) {
    const { data, next } = await rest(`${path}${sep}per_page=100&page=${page}`);
    items = items.concat(data);
    page = next;
  }
  return items;
}

// What starts a core's pipelines: a push to the repository, and the
// buildbot's daily run (it comes through the API, or a schedule or trigger).
// Daily is a run of that kind on at least two of the last four days.
const DAILY_SOURCES = new Set(['api', 'schedule', 'trigger']);
function runsOf(recent, lastPush) {
  const since = Date.now() - 4 * 86400000;
  const days = new Set(recent
    .filter(p => DAILY_SOURCES.has(p.source) && Date.parse(p.created_at) >= since)
    .map(p => p.created_at.slice(0, 10)));
  const daily = recent.find(p => DAILY_SOURCES.has(p.source));
  return {
    push: lastPush ? lastPush.created_at.slice(0, 10) : null,
    daily: days.size >= 2,
    lastDaily: daily ? daily.created_at.slice(0, 10) : null,
  };
}

async function loadProject(p) {
  let pipelines = [];
  if (p.default_branch) {
    // the last four days whole, so a day of many pushes does not hide the
    // daily runs before it; else just the latest
    const since = new Date(Date.now() - 4 * 86400000).toISOString();
    pipelines = (await rest(`projects/${p.id}/pipelines?ref=${encodeURIComponent(p.default_branch)}&updated_after=${since}&per_page=100`)).data;
    if (!pipelines.length) {
      pipelines = (await rest(`projects/${p.id}/pipelines?ref=${encodeURIComponent(p.default_branch)}&per_page=1`)).data;
    }
  }
  if (!pipelines.length) {
    pipelines = (await rest(`projects/${p.id}/pipelines?per_page=1`)).data;
  }
  const pipeline = pipelines[0] || null;
  let lastPush = pipelines.find(q => q.source === 'push');
  if (!lastPush && pipeline) {
    lastPush = (await rest(`projects/${p.id}/pipelines?source=push&per_page=1${p.default_branch ? `&ref=${encodeURIComponent(p.default_branch)}` : ''}`)).data[0];
  }
  const jobs = pipeline
    ? (await restAll(`projects/${p.id}/pipelines/${pipeline.id}/jobs`))
        .map(j => ({ name: j.name, status: j.status, retried: !!j.retried }))
    : [];
  return {
    id: p.id,
    name: p.name,
    path: p.path,
    path_with_namespace: p.path_with_namespace,
    web_url: p.web_url,
    default_branch: p.default_branch,
    pipeline: pipeline ? { status: pipeline.status } : null,
    runs: runsOf(pipelines, lastPush),
    jobs,
  };
}

const projects = [];
for (const group of GROUPS) {
  // archived projects are left out (no longer built)
  projects.push(...(await restAll(`groups/${group}/projects?order_by=path&sort=asc&with_shared=false&archived=false`)).filter(p => !p.archived));
}
const result = new Array(projects.length);
let next = 0, failed = 0;
const worker = async () => {
  while (next < projects.length) {
    const i = next++;
    try {
      result[i] = await loadProject(projects[i]);
    } catch (e) {
      failed++;
      console.error(`${projects[i].path_with_namespace}: ${e.message}`);
      const p = projects[i];
      result[i] = { id: p.id, name: p.name, path: p.path, path_with_namespace: p.path_with_namespace,
                    web_url: p.web_url, default_branch: p.default_branch, pipeline: null, jobs: [], error: true };
    }
  }
};
await Promise.all(Array.from({ length: token ? 8 : 4 }, worker));
// projects that never ran a pipeline are left out (nothing is built there);
// an unreadable one stays, marked
const built = result.filter(p => p.pipeline || p.error);
writeFileSync(out, JSON.stringify({ generated: new Date().toISOString(), projects: built }));
console.log(`${built.length} projects (${result.length - built.length} without a pipeline left out), ${failed} unreadable -> ${out}`);
if (failed > result.length / 10) process.exit(1); // keep the last good snapshot
