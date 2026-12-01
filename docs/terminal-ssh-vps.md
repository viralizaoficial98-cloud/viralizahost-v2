# Terminal SSH no navegador («Os meus VPS → Acesso → Abrir terminal SSH»)

O cliente abre uma sessão SSH ao seu próprio VPS no navegador, **ao lado do comando copiável**. O PowerShell e o Terminal continuam disponíveis, e são a forma de usar uma chave privada.

## Arquitetura

```
Navegador ──WSS (mesma origem)──▶ Apache/cPanel ──ws──▶ viralizahost-terminal (Node, 127.0.0.1:3101) ──SSH──▶ VPS do titular
   │                                                          │
   └─ POST /api/client/vps/:id {terminal_ticket}              └─ loopback + segredo: /api/internal/vps-terminal
        ▲ app Next (porta 3000, PM2 «viralizahost»)  ◀────────┘   (session · consume · verify · result · end)
```

- **Frontend:** `src/components/vps/VpsTerminal.tsx` (xterm.js). O navegador só envia o **ID do serviço**, no pedido do ticket.
- **App (Next):** `src/lib/vps/terminal.ts` e `src/lib/vps/hostkeys.ts`. Resolve o destino (IP, porta, utilizador) **a partir da instância autorizada**, reutilizando `managed()` das verificações de titularidade do PR #67. Recusa VMs de terceiros, internas e protegidas.
- **Serviço WS→SSH:** `scripts/terminal/server.mjs` (PM2 `viralizahost-terminal`). Não decide destinos nem acede à base de dados: chama a app por loopback com um segredo partilhado.

### Fluxo e controlos

1. `POST /api/client/vps/:id` com `{action:'terminal_ticket'}`. A app valida a sessão do portal, a titularidade e a chave de host registada. Devolve um **ticket de uso único, válido 30 s**, ligado ao utilizador, à sessão (`auth_sessions.id`) e à VM. Só o SHA-256 fica na base de dados. Limite: `TERMINAL_TICKETS_PER_MINUTE` (6 por omissão).
2. O navegador abre `wss://<origem>/ws/vps-terminal`, **sem parâmetros** no URL. No *handshake* o serviço exige:
   - **Origin exata** (`TERMINAL_ALLOWED_ORIGIN`; outra, ou uma só parecida, → 403);
   - **cookie `vh_session` válido**, confirmado pela app (→ 401);
   - limite de sessões por utilizador (→ 429).
3. **Primeira mensagem** (texto JSON): `{ticket, palavra-passe, cols, rows}`. É a única vez que a palavra-passe circula, pelo canal WSS autenticado. A app consome o ticket (atómico) e **volta a verificar sessão, titularidade e chave de host** antes de devolver o destino.
4. O serviço liga ao IP/porta/utilizador devolvidos pela app. A **chave de host é verificada antes de autenticar** (`hostVerifier`): se não for exatamente a registada, a ligação é cortada **sem enviar a palavra-passe**.
5. Em sessão: reverificação a cada `TERMINAL_VERIFY_SECONDS` (10 s) da sessão do portal, da titularidade e da chave de host. Perda de acesso, sessão expirada, logout ou chave revogada → o canal fecha.
6. **Desligar** (ou fechar o separador) fecha o WebSocket, o canal SSH e a ligação ao VPS.

### Limites (variáveis do serviço)

| Variável | Omissão | O que limita |
|---|---|---|
| `TERMINAL_MAX_MINUTES` | 60 | Duração máxima da sessão |
| `TERMINAL_IDLE_MINUTES` | 10 | Inatividade (sem entrada do cliente) |
| `TERMINAL_MAX_PER_PROFILE` | 2 | Sessões simultâneas por cliente (1 por VPS) |
| `TERMINAL_MAX_TOTAL` | 50 | Sessões simultâneas no serviço |
| `TERMINAL_MAX_MESSAGE` | 16384 | Bytes por mensagem do navegador (acima → ligação cortada) |
| `TERMINAL_AUTH_SECONDS` / `TERMINAL_CONNECT_SECONDS` | 15 / 15 | Tempo para autenticar e ligar |

### Credenciais, registos e auditoria

- A palavra-passe **só passa pelo WSS autenticado**. Fica em memória durante a tentativa e a referência local é descartada logo a seguir. Nunca vai para URLs, base de dados, registos, analytics nem para o armazenamento do navegador (campo não controlado, limpo após o envio).
- **Limite honesto:** o `ssh2` guarda internamente a configuração enquanto a ligação existe, e o JavaScript não permite apagar memória. O que se garante é não a guardar, não a registar e não a manter referenciada.
- Os registos do serviço têm apenas metadados (`listening`, `handshake_refused`, `session_closed` com motivo e duração). **Nunca** palavras-passe, tickets, cookies nem o conteúdo do terminal.
- Auditoria: a tabela `vps_terminal_sessions` (quem, serviço, VM, utilizador SSH, IP do cliente, início, fim, resultado e motivo) e o evento `client_terminal` do VPS («terminal SSH: utilizador root, resultado ready, fim user»).

## Identidade do servidor (chave de host)

A ligação só é feita se existir uma **impressão digital registada e validada** para essa VM (`vps_host_keys`, estado `trusted`). Sem ela (ou depois de mudar) o terminal fica bloqueado e o cliente vê «Identidade do servidor por verificar», com a orientação de pedir suporte. O PowerShell e o Terminal não são afetados.

- **Reinstalação:** a reinstalação pelo portal passa a chave a `superseded`. A nova chave tem de ser validada e registada de novo.
- **VM trocada:** uma chave registada para outra VM não vale.
- Quem regista: **só administradores** (Pedidos → Encomendas → cartão «Terminal SSH: chave de host do servidor»), com o canal usado e a confirmação «VALIDEI».

### Validar e registar a chave de host de um VPS já entregue (ex.: VM 2225125)

1. **Identificar o serviço.** No painel, pesquise a VM em Pedidos → Encomendas, ou na base de dados:
   ```sql
   SELECT s.id, o.order_number, v.provider_vm_id, v.ipv4
   FROM services s JOIN vps_provider_orders v ON v.service_id = s.id LEFT JOIN orders o ON o.id = s.order_id
   WHERE v.provider_vm_id = '2225125';
   ```
   Confirme que está associado ao cliente certo e que não é uma VM interna ou protegida (nesses casos o terminal está sempre recusado).
2. **Obter a impressão digital por um canal independente do SSH.** No hPanel do VPS 2225125, abra o terminal do navegador (ou peça ao suporte da Hostinger) e execute:
   ```bash
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256
   ```
   O resultado é `256 SHA256:… root@… (ED25519)`. Copie o `SHA256:…`.
3. **(Opcional) Comparar com o que a rede apresenta**, a partir de uma máquina da equipa:
   ```bash
   node scripts/vps/hostkey-scan.mjs <IP do VPS>
   ```
   Isto **não valida nada**: só compara. Se for diferente da do passo 2, **pare**: pode haver interceção ou o servidor tem outra chave por omissão. Não registe.
4. **Registar** no cartão da encomenda: cole a impressão digital, escolha o canal («Consola do hPanel»), escreva `VALIDEI` e carregue em «Registar chave validada».
5. **Testar** como cliente (ou com o cliente): Acesso → «Abrir terminal SSH».

Repita depois de **qualquer reinstalação**. A impressão digital a registar é a do algoritmo que o cliente SSH negoceia: normalmente `ssh-ed25519`. Se o servidor só tiver RSA, use a de `ssh_host_rsa_key.pub` e confirme com o passo 3.

## Deploy

**Há migração:** `database/mariadb/migrations/20261212_26_vps_terminal.sql`. Só cria as tabelas novas `vps_host_keys`, `vps_terminal_tickets` e `vps_terminal_sessions`, e é idempotente.

### Ordem

1. **Código e dependências** (novas: `ws`, `ssh2`, `@xterm/xterm`, `@xterm/addon-fit`): seguir o bloco de publicação habitual (`docs/publicacao-cloud-vps.md`), com `npm ci`.
2. **Migração:**
   ```bash
   node --env-file=.env.local scripts/mariadb/migrate-schema.mjs --dry-run
   node --env-file=.env.local scripts/mariadb/migrate-schema.mjs
   ```
3. **Segredo partilhado** (≥ 32 caracteres), igual na app e no serviço:
   ```bash
   openssl rand -hex 32        # → TERMINAL_INTERNAL_SECRET
   ```
   Acrescente `TERMINAL_INTERNAL_SECRET=<valor>` ao `.env.local` da app (pasta de produção) e crie o ficheiro de ambiente do serviço, fora do Git:
   ```bash
   install -m 600 -o <utilizador-pm2> /dev/null /etc/viralizahost/terminal.env
   cat >> /etc/viralizahost/terminal.env <<'ENV'
   TERMINAL_INTERNAL_SECRET=<o mesmo valor>
   TERMINAL_ALLOWED_ORIGIN=https://viralizahost.com
   TERMINAL_APP_URL=http://127.0.0.1:3000
   TERMINAL_HOST=127.0.0.1
   TERMINAL_PORT=3101
   ENV
   ```
   Se o site também responder em `https://www.viralizahost.com`, liste as duas origens, separadas por vírgula.
   **Em produção NÃO definir** `TERMINAL_ALLOW_PRIVATE_TARGETS` nem `VPS_SSH_PORT` (existem só para o ensaio: sem eles, IPs privados e portas diferentes de 22 são recusados).
4. **Reiniciar a app** (`pm2 restart viralizahost`, sem `--update-env`) e **arrancar o serviço**:
   ```bash
   pm2 start scripts/terminal/ecosystem.config.cjs   # TERMINAL_ENV_FILE=/etc/viralizahost/terminal.env por omissão
   pm2 save
   curl -s http://127.0.0.1:3101/health               # {"ok":true,"sessions":0}
   ```
5. **Apache/cPanel (WSS na mesma origem).** A produção é servida pelo PM2 `viralizahost` na porta 3000 atrás do Apache (`docs/publicacao-painel.md`). **A configuração do Apache não está neste repositório**, por isso não foi verificada aqui: confirme no servidor como o proxy atual está declarado:
   ```bash
   grep -RIn "ProxyPass\|RewriteRule.*\[P" /etc/apache2/conf.d /etc/apache2/conf/httpd.conf /etc/apache2/conf.d/userdata 2>/dev/null | grep -i viralizahost
   httpd -M | grep -E "proxy_(wstunnel|http)"          # precisa de proxy_wstunnel
   ```
   Se faltar o módulo: `dnf install ea-apache24-mod_proxy_wstunnel`. Depois crie um include do cPanel para o vhost SSL (o caminho exato depende do utilizador e do domínio):
   ```apache
   # /etc/apache2/conf.d/userdata/ssl/2_4/<utilizador>/viralizahost.com/terminal.conf
   <IfModule proxy_wstunnel_module>
     ProxyPass        "/ws/vps-terminal" "ws://127.0.0.1:3101/ws/vps-terminal" retry=0 timeout=3600
     ProxyPassReverse "/ws/vps-terminal" "ws://127.0.0.1:3101/ws/vps-terminal"
   </IfModule>
   # segunda camada: a rota interna nunca é pública (a app já recusa, e exige segredo)
   <LocationMatch "^/api/internal/">
     Require all denied
   </LocationMatch>
   ```
   **A ordem conta:** esta regra tem de ser avaliada **antes** do `ProxyPass /` da aplicação (o Apache usa a primeira que corresponde). Se a aplicação estiver proxied por `ProxyPass /` ou por `RewriteRule … [P]`, coloque o include antes ou use a mesma técnica. Depois:
   ```bash
   /scripts/rebuildhttpdconf && /scripts/restartsrv_httpd
   ```
   Verificação (deve responder `101 Switching Protocols`, ou 401/403 por não termos cookie e origem):
   ```bash
   curl -sk -i -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGVzdGU=" -H "Origin: https://evil.example" https://viralizahost.com/ws/vps-terminal | head -1   # 403
   ```
6. **Validar** a chave de host do primeiro VPS (secção acima) e testar como cliente.

Enquanto o passo 5 não estiver feito, o botão mostra «Não foi possível ligar» e o acesso por SSH local continua a funcionar.

### Operar no PM2

```bash
pm2 ls                                            # viralizahost e viralizahost-terminal
pm2 logs viralizahost-terminal --lines 50 --nostream   # só metadados
pm2 restart viralizahost-terminal                 # as sessões abertas fecham («servidor fechou a ligação»)
curl -s http://127.0.0.1:3101/health
pm2 install pm2-logrotate                         # recomendado
```

Os limites mudam-se no `terminal.env` e com `pm2 restart viralizahost-terminal`. Alterar o segredo exige o mesmo valor no `.env.local` da app e reiniciar **os dois**.

### Reversão

1. `pm2 delete viralizahost-terminal && pm2 save`.
2. Remover o `terminal.conf` do Apache e correr `/scripts/rebuildhttpdconf && /scripts/restartsrv_httpd`.
3. Reverter o código e reiniciar `viralizahost`: o botão desaparece e a rota interna deixa de existir. O acesso por SSH local nunca foi afetado.
4. A migração é **aditiva e pode ficar**. Só depois de reverter o código, se quiser remover:
   ```sql
   DROP TABLE vps_terminal_tickets, vps_terminal_sessions, vps_host_keys;
   ```
   (Perde as impressões digitais registadas e a auditoria de sessões.)

## Testes (ensaio fora de produção)

`scripts/mariadb/rehearsal/vps-terminal-e2e.cjs` (104 verificações). Usa:
- um **servidor SSH descartável** (`fake-ssh.cjs`, `ssh2`, chave de host efémera);
- o serviço real do terminal;
- a «borda» `mock-edge.mjs`, que substitui o Apache e põe o X-Forwarded-For como ele.

Cobre:
- entrada, comandos, redimensionamento e encerramento (`exit` e «Desligar»);
- palavra-passe errada;
- outro cliente (pedido de ticket e uso de um ticket alheio);
- VM protegida, interna e de outro serviço;
- destino forjado (URL e mensagem);
- origem inválida (inclusive parecida e ausente), sem cookie e sessão inválida;
- ticket reutilizado e expirado, e limite de tickets;
- chave de host desconhecida, **alterada** (o servidor SSH confirma que **não recebeu nenhuma tentativa de autenticação**), revogada entre o ticket e a sessão e invalidada por reinstalação;
- revogação a meio da sessão: associação revogada, chave de host revogada, sessão do portal expirada e logout;
- limites: sessões simultâneas, mensagem demasiado grande, inatividade, duração máxima e 2.ª sessão no mesmo VPS;
- rota interna inacessível pela borda e com X-Forwarded-For de fora;
- palavra-passe, conteúdo do terminal e cookies ausentes da base de dados e dos registos;
- interface em desktop e iPhone (estados, «Desligar», nada no armazenamento do navegador).

Capturas em `docs/capturas/vps-terminal-ssh/`.

## Fora desta versão

- **Chave privada no navegador:** não. Use o PowerShell ou o Terminal locais.
- **Rotação do segredo e múltiplas instâncias do serviço:** os limites são em memória, por processo (um processo PM2).
- **A consola web da Hostinger continua sem API.** Este terminal é o SSH da própria ViralizaHost, não uma consola do hipervisor: sem rede ou sem SSH no VPS, não funciona (o modo de recuperação continua por suporte).
