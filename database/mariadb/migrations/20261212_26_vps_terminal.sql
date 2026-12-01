-- Terminal SSH no navegador (Área do Cliente → Os meus VPS → Acesso).
-- Só acrescenta tabelas novas (idempotente). Nenhuma palavra-passe, chave privada ou conteúdo de terminal é guardado aqui.

-- Impressão digital da chave de host SSH de cada VM, validada por um canal independente e registada por um administrador.
-- Sem uma chave «trusted» a ligação é bloqueada. Após reinstalar, a chave passa a «superseded» e exige nova validação explícita.
CREATE TABLE IF NOT EXISTS vps_host_keys (
  id CHAR(36) NOT NULL PRIMARY KEY,
  service_id CHAR(36) NOT NULL,
  provider_vm_id VARCHAR(64) NOT NULL,
  algorithm VARCHAR(40) NULL,
  fingerprint VARCHAR(80) NOT NULL,                       -- SHA256:<base64 sem padding>, como o OpenSSH
  status ENUM('trusted','superseded','revoked') NOT NULL DEFAULT 'trusted',
  validation_channel VARCHAR(40) NOT NULL,                -- hpanel_console | support_ticket | in_person | other
  note VARCHAR(300) NULL,
  validated_by CHAR(36) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  superseded_at DATETIME(6) NULL,
  superseded_reason VARCHAR(40) NULL,                     -- reinstall | replaced | revoked | vm_changed
  KEY vps_host_keys_service (service_id, status),
  KEY vps_host_keys_vm (provider_vm_id)
);

-- Tickets de uso único (validade de segundos), ligados ao utilizador, à sessão do portal e à VM. Só o SHA-256 é guardado.
CREATE TABLE IF NOT EXISTS vps_terminal_tickets (
  id CHAR(36) NOT NULL PRIMARY KEY,
  ticket_hash CHAR(64) NOT NULL,
  profile_id CHAR(36) NOT NULL,
  session_id CHAR(36) NOT NULL,                           -- auth_sessions.id
  service_id CHAR(36) NOT NULL,
  provider_vm_id VARCHAR(64) NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  expires_at DATETIME(6) NOT NULL,
  used_at DATETIME(6) NULL,
  UNIQUE KEY vps_terminal_tickets_hash (ticket_hash),
  KEY vps_terminal_tickets_exp (expires_at)
);

-- Auditoria das sessões: só metadados (quem, que serviço, quando, resultado). Nunca o conteúdo do terminal.
CREATE TABLE IF NOT EXISTS vps_terminal_sessions (
  id CHAR(36) NOT NULL PRIMARY KEY,
  service_id CHAR(36) NOT NULL,
  profile_id CHAR(36) NOT NULL,
  provider_vm_id VARCHAR(64) NOT NULL,
  ssh_user VARCHAR(64) NOT NULL,
  client_ip VARCHAR(45) NULL,
  started_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  ended_at DATETIME(6) NULL,
  result VARCHAR(30) NOT NULL DEFAULT 'connecting',       -- connecting | ready | auth_failed | hostkey_missing | hostkey_changed | refused | error
  end_reason VARCHAR(40) NULL,                            -- user | idle | max_duration | session_expired | access_revoked | server | error
  KEY vps_terminal_sessions_service (service_id, started_at),
  KEY vps_terminal_sessions_profile (profile_id, started_at)
);
