-- TrapWire D1 schema (structure only; no seed data)

CREATE TABLE alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mint TEXT, symbol TEXT, name TEXT,
      trigger_type TEXT, trap_score INTEGER,
      flags_json TEXT, formatted_alert TEXT,
      created_at INTEGER
    );

CREATE TABLE community_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mint TEXT NOT NULL,
      reason TEXT NOT NULL,
      note TEXT,
      evidence_url TEXT,
      verified INTEGER DEFAULT 0,
      trap_score INTEGER,
      flags_json TEXT,
      created_at INTEGER NOT NULL
    );

CREATE TABLE flagged_devs (
      wallet TEXT PRIMARY KEY,
      offense_count INTEGER DEFAULT 0,
      reasons_json TEXT,
      last_mint TEXT, last_symbol TEXT,
      first_seen INTEGER, last_seen INTEGER,
      offense_mints_json TEXT
    );

CREATE TABLE flagged_funders (
      wallet TEXT PRIMARY KEY,
      offense_count INTEGER DEFAULT 0,
      linked_devs_json TEXT,
      last_mint TEXT,
      first_seen INTEGER, last_seen INTEGER,
      offense_mints_json TEXT
    );

CREATE TABLE launches (
      mint TEXT PRIMARY KEY,
      name TEXT, symbol TEXT, uri TEXT,
      image_url TEXT, image_hash TEXT,
      dev_wallet TEXT, initial_buy_sol REAL, mcap_sol REAL,
      slot INTEGER, created_at INTEGER,
      create_sig TEXT, pool TEXT,
      norm_symbol TEXT, norm_name TEXT,
      max_mcap_sol REAL, migrated INTEGER DEFAULT 0,
      scanned INTEGER DEFAULT 0,
      clone_of TEXT
    );

CREATE TABLE scans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mint TEXT, trigger_type TEXT,
      latency_ms INTEGER, rpc_calls_json TEXT, cu_estimate INTEGER,
      throttled_json TEXT, trap_score INTEGER, alerted INTEGER,
      result_json TEXT, created_at INTEGER
    );

CREATE INDEX idx_alerts_mint ON alerts(mint);

CREATE INDEX idx_launches_dev ON launches(dev_wallet);

CREATE INDEX idx_launches_img ON launches(image_hash);

CREATE INDEX idx_launches_name ON launches(norm_name);

CREATE INDEX idx_launches_sym ON launches(norm_symbol);

CREATE INDEX idx_reports_mint ON community_reports(mint);

CREATE INDEX idx_scans_mint ON scans(mint);

CREATE TABLE IF NOT EXISTS rpc_daily_usage (day TEXT PRIMARY KEY, live_scans INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rpc_ip_usage (ip_hash TEXT NOT NULL, hour_bucket TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (ip_hash, hour_bucket));
