// A stand-in for the platform's `elma-dev` CLI (deploy-tool.test.mjs), copied into a fake platform worktree. It records
// its arguments, working directory and the platform names in its environment (with values: they are synthetic) to
// FAKE_ELMA_LOG, and prints a token the way a careless command would. It contacts no server.
import { appendFileSync } from 'node:fs';

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(ELMA|DEPLOY_)/i.test(key)));
appendFileSync(process.env.FAKE_ELMA_LOG, `${JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env })}\n`);
process.stdout.write(`Deploy: ${process.argv[4]} -> ${process.argv[3]} with ${process.env[`ELMA_${process.argv[3].toUpperCase()}_TOKEN`]}\nDeployment: OK\n`);
