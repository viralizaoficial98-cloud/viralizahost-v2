/* eslint-disable @typescript-eslint/no-require-imports -- ficheiro de configuração do PM2 (CommonJS) */
// PM2 do serviço do terminal SSH (um processo, ao lado do «viralizahost»). O ficheiro de ambiente NÃO vai para o Git.
//   pm2 start scripts/terminal/ecosystem.config.cjs && pm2 save
const path = require('node:path')
const dir = path.resolve(__dirname, '../..')
module.exports = { apps: [{
  name: 'viralizahost-terminal', cwd: dir, script: 'scripts/terminal/server.mjs',
  node_args: `--env-file=${process.env.TERMINAL_ENV_FILE || '/etc/viralizahost/terminal.env'}`,
  instances: 1, exec_mode: 'fork', autorestart: true, max_restarts: 20, restart_delay: 2000, kill_timeout: 5000, max_memory_restart: '300M', time: true,
  // sem NODE_ENV forçado, sem variáveis da shell: tudo vem do ficheiro de ambiente
}] }
