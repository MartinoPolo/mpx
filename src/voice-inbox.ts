import { execFileSync } from 'node:child_process';
import path from 'node:path';

interface Session {
  sessionId: string;
  projectFolder: string;
  projectName: string;
  title: string;
  account: string | null;
  harness: string;
  openHitlCount: number;
  priority: number;
}

interface Question {
  itemId: string;
  kind: string;
  status: string;
  title: string;
  body: string;
  options: { key: string; text: string }[];
  recommendation: string | null;
  blocker: boolean;
  createdAt: string;
  updatedAt: string;
  evidence: unknown[];
}

interface Detail {
  sessionId: string;
  account: string | null;
  projectPath: string;
  lifecycle: string;
  groups: { items: Question[] }[];
}

async function read(route: string): Promise<unknown> {
  const response = await fetch('http://127.0.0.1:4777/api/' + route, {
    redirect: 'error', signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error(`Control Center returned ${response.status} for ${route}`);
  return response.json();
}

function personalCheckouts(projects: string[], root: string | undefined) {
  if (!root || !path.isAbsolute(root) || !projects.length || projects.some(name => !/^[\w.-]+$/.test(name) || /^\.+$/.test(name))) {
    throw new Error('Provide MPX_PROJECTS and personal project folder names, e.g. node src/voice-inbox.ts mpx videoLab');
  }
  return projects.flatMap(name => {
    const records = execFileSync('git', ['-C', path.join(root, name), 'worktree', 'list', '--porcelain', '-z'], {
      encoding: 'utf8', timeout: 3000, windowsHide: true,
    });
    return records.split('\0').filter(record => record.startsWith('worktree ')).map(record => record.slice('worktree '.length));
  });
}

export async function voiceInbox(folders: string[], request = read, target?: string) {
  const listing = await request('live-sessions') as { live: Session[]; closed: Session[]; orcaAvailable: boolean };
  const sessions = [...listing.live, ...listing.closed].filter(session =>
    (!target || session.sessionId === target) && session.account === 'personal' && session.openHitlCount > 0 && path.isAbsolute(session.projectFolder) &&
    folders.some(folder => path.relative(folder, session.projectFolder) === ''));
  const unavailable: string[] = [];
  const batches = await Promise.all(sessions.map(async session => {
    const { sessionId, projectName, harness, priority } = session;
    try {
      const detail = await request('hitl/sessions/' + encodeURIComponent(sessionId) + '?include=replied') as Detail;
      if (detail.account !== session.account || detail.sessionId !== sessionId ||
          !path.isAbsolute(detail.projectPath) || path.relative(session.projectFolder, detail.projectPath) !== '') {
        throw new Error('Session changed');
      }
      if (!['open', 'closed-unresolved'].includes(detail.lifecycle)) return [];
      return detail.groups.flatMap(group => group.items
        .filter(item => item.kind === 'question' && item.status === 'open')
        .map(({ itemId, updatedAt, createdAt, title, body, options, recommendation, blocker, evidence }) => ({
          sessionId, sessionTitle: session.title, projectName, harness, priority, itemId, updatedAt, createdAt, title, body,
          options, recommendation, blocker, evidenceCount: evidence.length,
        })));
    } catch {
      unavailable.push(sessionId);
      return [];
    }
  }));
  const questions = batches.flat().sort((left, right) =>
    Number(right.blocker) - Number(left.blocker) || right.priority - left.priority ||
    left.createdAt.localeCompare(right.createdAt));
  return { orcaAvailable: listing.orcaAvailable, unavailable, questions };
}

export function summariseQuestions(questions: Awaited<ReturnType<typeof voiceInbox>>['questions']) {
  const grouped = new Map<string, { first: typeof questions[number]; count: number }>();
  for (const question of questions) {
    const group = grouped.get(question.sessionId);
    if (group) group.count++;
    else grouped.set(question.sessionId, { first: question, count: 1 });
  }
  return Array.from(grouped.values(), ({ first, count }) => {
    return {
      sessionId: first.sessionId, project: first.projectName, harness: first.harness,
      session: first.sessionTitle.slice(0, 100), count, next: first.title.slice(0, 120), blocker: first.blocker,
    };
  });
}

if (import.meta.main) {
  const projects = process.argv.slice(2);
  const target = projects[0] === '--session' ? projects.splice(0, 2)[1] : undefined;
  const result = await voiceInbox(personalCheckouts(projects, process.env.MPX_PROJECTS), read, target);
  const { questions, ...status } = result;
  console.log(JSON.stringify(target ? result : { ...status, sessions: summariseQuestions(questions) }));
  if (!result.orcaAvailable || result.unavailable.length) process.exitCode = 1;
}
