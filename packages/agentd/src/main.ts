import { join } from 'node:path';
import { loadConfig } from './config.js';
import { Agentd } from './agentd.js';
import { LinkClient } from './link.js';
import { Outbox } from './outbox.js';
import { PaseoBridge } from './paseo.js';
import { makeExec, makeWorkProbe } from './catalog.js';
import { claudeAdapter } from './cli/claude.js';
import { codexAdapter } from './cli/codex.js';
import { antigravityAdapter } from './cli/antigravity.js';

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

async function main(): Promise<void> {
  const config = loadConfig();
  const outbox = new Outbox(join(config.stateDir, 'outbox.sqlite'));
  outbox.prune(3 * 24 * 3600_000);
  const chatExec = makeExec(config.runAs);
  const localExec = makeExec(null);
  let link: LinkClient | null = null;
  const send = (message: Record<string, unknown>) => link?.send(message) ?? false;

  const paseo = new PaseoBridge({
    url: config.paseoUrl,
    password: config.paseoPassword,
    exec: localExec,
    paseoHome: config.paseoHome,
    onEvent: (event) => send({ type: 'work.event', event }),
  });

  const agentd = new Agentd({
    adapters: {
      claude: claudeAdapter(config.binaries.claude),
      codex: codexAdapter(config.binaries.codex),
      antigravity: antigravityAdapter(config.binaries.antigravity),
    },
    outbox,
    exec: chatExec,
    paseo,
    send,
    stateDir: config.stateDir,
    maxConcurrentRuns: config.maxConcurrentRuns,
    runAs: config.runAs,
    workProbe: makeWorkProbe(config.workProbe),
    log,
  });

  await paseo.connect().catch((error) => log(`paseo: not connected yet (${error instanceof Error ? error.message : error})`));
  await agentd.refreshProviders();
  log(`providers: ${agentd.hello().providers ? JSON.stringify((agentd.hello().providers as any[]).map((p) => `${p.provider}:${p.installed ? p.version : 'missing'}:auth=${p.authenticated}`)) : ''}`);

  link = new LinkClient({
    url: config.linkUrl,
    token: config.token,
    onOpen: () => agentd.onLinkOpen(),
    onMessage: (data) => { agentd.handle(data).catch((error) => log(`handle error: ${error instanceof Error ? error.message : error}`)); },
    log,
  });
  link.start();

  setInterval(() => send(agentd.metricsMessage()), 60_000).unref();
  setInterval(async () => {
    if (!paseo.connected) await paseo.connect().catch(() => undefined);
    const providers = await agentd.refreshProviders();
    send({ type: 'providers', providers, github: agentd.githubStatus });
  }, 30 * 60_000).unref();

  const shutdown = async (signal: string) => {
    log(`received ${signal}, shutting down`);
    link?.stop();
    await paseo.close();
    outbox.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((error) => {
  console.error(`agentd failed to start: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
