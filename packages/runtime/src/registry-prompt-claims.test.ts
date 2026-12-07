import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentSummary, RunGraphApi, RunLlmApi } from '@openadminos/agent-sdk';
import { createQueuedRun, executeRun } from './index.js';

const registryPath = (slug: string) => resolve(fileURLToPath(new URL('../../../agents/', import.meta.url)), slug);

/** Runs a registry agent on the given Graph records and returns every model request it made. */
async function modelRequests(slug: string, records: unknown[], reply = 'Reviewed.', graphRequests: Array<{ path?: string; query?: Record<string, unknown> }> = []): Promise<Array<{ system?: string; prompt: string }>> {
  const agent = { id: slug, slug, name: slug, description: 'Prompt claim test', installedAt: new Date().toISOString(), requiresEntraTier: 'free', author: { name: 'Test', verified: false }, mode: 'read', category: 'devices', tier: 'agent', scopes: [], version: '1.0.0', registryPath: registryPath(slug) } as AgentSummary;
  const requests: Array<{ system?: string; prompt: string }> = [];
  const llm = {
    available: true,
    complete: async (request: { system?: string; prompt: string }) => { requests.push(request); return { text: reply, model: 'test' }; },
    async *stream(request: { system?: string; prompt: string }) { requests.push(request); yield { delta: reply, accumulated: reply, model: 'test', done: true }; },
  } as unknown as RunLlmApi;
  const graph = { request: async (request: { path?: string; query?: Record<string, unknown> }) => { graphRequests.push(request); return { value: records }; } } as unknown as RunGraphApi;
  const completed = await executeRun({ run: createQueuedRun({ agent, providerId: 'ollama' }), agent, providerId: 'ollama', llm, createGraph: () => graph, onProgress: () => {} });
  assert.equal(completed.status, 'completed', completed.error);
  return requests;
}

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

test('find-inactive-devices describes its bands as the disjoint ranges they are', async () => {
  const device = (id: string, days: number) => ({ id, deviceName: id, operatingSystem: 'Windows', complianceState: 'compliant', managedDeviceOwnerType: 'company', lastSyncDateTime: daysAgo(days) });
  const [request] = await modelRequests('find-inactive-devices', [device('fresh', 1), device('warn', 40), device('stale', 100), device('retire', 200)]);
  assert.match(request!.prompt, /Each inactive device is in one band only/);
  // A device 200 days inactive is counted in the retire band alone, so the labels are ranges, not ">=".
  assert.match(request!.prompt, /Warn band \(30 to under 90 days\): 1 devices\./);
  assert.match(request!.prompt, /Stale band \(90 to under 180 days\): 1 devices\./);
  assert.match(request!.prompt, /Retire band \(180 days or more\): 1 devices\./);
});

test('sign-in-failure-explainer asks Graph for the window its prompt names', async () => {
  const failure = (id: string) => ({ id, createdDateTime: daysAgo(0), userPrincipalName: `${id}@contoso.example`, appDisplayName: 'Office', clientAppUsed: 'Browser', conditionalAccessStatus: 'failure', status: { errorCode: 53003, failureReason: 'Blocked by Conditional Access' } });
  const graphRequests: Array<{ path?: string; query?: Record<string, unknown> }> = [];
  const before = Date.now();
  const [request] = await modelRequests('sign-in-failure-explainer', [failure('a'), failure('b')], 'Reviewed.', graphRequests);
  assert.match(request!.prompt, /2 sign-in failures in the\s+last 24 hours\./);
  // The 24 hours are in the query, not only in the prompt's wording.
  const filter = String(graphRequests[0]!.query!.$filter);
  const since = /^status\/errorCode ne 0 and createdDateTime ge (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)$/.exec(filter);
  assert.ok(since, filter);
  const hours = (before - Date.parse(since[1]!)) / 3_600_000;
  assert.ok(hours > 23.99 && hours < 24.01, `${hours} hours`);
});

test('risky-sign-in-triage gives the roll-up the user each triage line is about', async () => {
  const risky = (name: string) => ({ id: name, userPrincipalName: `${name}@contoso.example`, userDisplayName: name, riskLevel: 'high', riskState: 'atRisk', riskDetail: 'none', riskLastUpdatedDateTime: daysAgo(1), isDeleted: false, isProcessing: false });
  const requests = await modelRequests('risky-sign-in-triage', [risky('anna'), risky('bela')], 'user: anna@contoso.example\nclassification: unclear-needs-review\nreasoning: Active high risk.\nnext-step: review');
  const perUser = requests.filter((request) => request.prompt.includes('Risky user record:'));
  assert.equal(perUser.length, 2);
  for (const request of perUser) assert.match(request.prompt, /1\. `user: <the User value of this record>`/);
  // The roll-up is asked for the highest-priority users and reads only the triage lines.
  const rollUp = requests.at(-1)!;
  assert.match(rollUp.prompt, /Highest-priority users/);
  assert.match(rollUp.prompt, /user: anna@contoso\.example/);
});

test('intune-device-posture-auditor keeps its report format out of the fenced prompt', async () => {
  const source = await readFile(resolve(registryPath('intune-device-posture-auditor'), 'agent.mjs'), 'utf8');
  const promptBuilder = source.slice(source.indexOf('function buildPrompt'), source.indexOf('function fallbackSummary'));
  // The broker fences the whole prompt as tenant data; instructions there are ones the model is told not to follow.
  assert.doesNotMatch(promptBuilder, /Write a compact report|Do not invent|Mention that/);
  const call = source.slice(source.indexOf('brokerRequest("llm.complete"'), source.indexOf('const llmText'));
  assert.match(call, /system: \[[\s\S]*Write a compact report with these sections:[\s\S]*\]\.join/);
});
