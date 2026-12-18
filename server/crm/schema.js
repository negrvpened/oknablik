// Таблицы CRM. Заявки с сайта остаются в website_requests: к ней только добавляются столбцы.

export async function migrateCrm(pool) {
  await pool.query(`
    ALTER TABLE website_requests
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'new',
      ADD COLUMN IF NOT EXISTS stage_reached SMALLINT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS manager TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS measure_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS called_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS ordered_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS lost_reason TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS phone_norm TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS track JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  `);
  await pool.query(`UPDATE website_requests SET phone_norm = right(regexp_replace(phone, '\\D', '', 'g'), 10) WHERE phone_norm = ''`);
  await pool.query("CREATE INDEX IF NOT EXISTS website_requests_created_idx ON website_requests (created_at)");
  await pool.query("CREATE INDEX IF NOT EXISTS website_requests_phone_idx ON website_requests (phone_norm)");
  await pool.query("CREATE INDEX IF NOT EXISTS website_requests_status_idx ON website_requests (status)");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS lead_events (
      id BIGSERIAL PRIMARY KEY,
      lead_id BIGINT NOT NULL REFERENCES website_requests(id) ON DELETE CASCADE,
      at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      user_name TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT ''
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS lead_events_lead_idx ON lead_events (lead_id, at)");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_orders (
      id BIGSERIAL PRIMARY KEY,
      lead_id BIGINT REFERENCES website_requests(id) ON DELETE SET NULL,
      customer_name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      total NUMERIC(12,2) NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_schedule (
      id BIGSERIAL PRIMARY KEY,
      order_id BIGINT NOT NULL REFERENCES crm_orders(id) ON DELETE CASCADE,
      due_date DATE NOT NULL,
      amount NUMERIC(12,2) NOT NULL
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS crm_schedule_order_idx ON crm_schedule (order_id)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_payments (
      id BIGSERIAL PRIMARY KEY,
      order_id BIGINT NOT NULL REFERENCES crm_orders(id) ON DELETE CASCADE,
      paid_at DATE NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      user_name TEXT NOT NULL DEFAULT '',
      is_prepay BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query("ALTER TABLE crm_payments ADD COLUMN IF NOT EXISTS is_prepay BOOLEAN NOT NULL DEFAULT FALSE");
  await pool.query("CREATE INDEX IF NOT EXISTS crm_payments_order_idx ON crm_payments (order_id)");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS metrika_daily (
      date DATE PRIMARY KEY,
      visits INTEGER NOT NULL DEFAULT 0,
      users INTEGER NOT NULL DEFAULT 0,
      pageviews INTEGER NOT NULL DEFAULT 0
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS metrika_sources (
      date DATE NOT NULL,
      source_id TEXT NOT NULL,
      source_name TEXT NOT NULL DEFAULT '',
      visits INTEGER NOT NULL DEFAULT 0,
      users INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, source_id)
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_kv (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL DEFAULT '{}'::jsonb
    )`);

  // ---------- сотрудники, выезды, начисления ----------
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_staff (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'installer',
      login TEXT NOT NULL UNIQUE,
      pass_salt TEXT NOT NULL DEFAULT '',
      pass_hash TEXT NOT NULL DEFAULT '',
      pass_version INTEGER NOT NULL DEFAULT 1,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_jobs (
      id BIGSERIAL PRIMARY KEY,
      staff_id BIGINT REFERENCES crm_staff(id) ON DELETE SET NULL,
      kind TEXT NOT NULL DEFAULT 'install',
      contract_id BIGINT,
      customer_name TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      scheduled_at TIMESTAMPTZ,
      status TEXT NOT NULL DEFAULT 'planned',
      note TEXT NOT NULL DEFAULT '',
      result_note TEXT NOT NULL DEFAULT '',
      done_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`ALTER TABLE crm_jobs
    ADD COLUMN IF NOT EXISTS locality TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS interest TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS client_comment TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS lead_id BIGINT`);
  await pool.query("CREATE INDEX IF NOT EXISTS crm_jobs_staff_idx ON crm_jobs (staff_id, scheduled_at)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_staff_entries (
      id BIGSERIAL PRIMARY KEY,
      staff_id BIGINT NOT NULL REFERENCES crm_staff(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      entry_date DATE NOT NULL,
      job_id BIGINT REFERENCES crm_jobs(id) ON DELETE SET NULL,
      subject TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      user_name TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS crm_staff_entries_idx ON crm_staff_entries (staff_id, entry_date)");

  // ---------- клиенты, договоры, автомобили ----------
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_clients (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      phone_norm TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS crm_clients_phone_idx ON crm_clients (phone_norm)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_contracts (
      id BIGSERIAL PRIMARY KEY,
      client_id BIGINT NOT NULL REFERENCES crm_clients(id) ON DELETE CASCADE,
      number TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      signed_at DATE NOT NULL,
      deadline_at DATE,
      installed_at DATE,
      warranty_months INTEGER NOT NULL DEFAULT 36,
      cancelled BOOLEAN NOT NULL DEFAULT FALSE,
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS crm_contracts_client_idx ON crm_contracts (client_id)");
  await pool.query("ALTER TABLE crm_jobs ADD COLUMN IF NOT EXISTS car_id BIGINT");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_cars (
      id BIGSERIAL PRIMARY KEY,
      model TEXT NOT NULL,
      plate TEXT NOT NULL DEFAULT '',
      year INTEGER,
      staff_id BIGINT REFERENCES crm_staff(id) ON DELETE SET NULL,
      osago_until DATE,
      service_until DATE,
      mileage INTEGER,
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);

  // ---------- сотрудники, выезды, начисления ----------
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_staff (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'installer',
      login TEXT NOT NULL UNIQUE,
      pass_salt TEXT NOT NULL DEFAULT '',
      pass_hash TEXT NOT NULL DEFAULT '',
      pass_version INTEGER NOT NULL DEFAULT 1,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_clients (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      phone_norm TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS crm_clients_phone_idx ON crm_clients (phone_norm)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_contracts (
      id BIGSERIAL PRIMARY KEY,
      client_id BIGINT NOT NULL REFERENCES crm_clients(id) ON DELETE CASCADE,
      number TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      signed_at DATE NOT NULL,
      deadline_at DATE,
      installed_at DATE,
      warranty_months INTEGER NOT NULL DEFAULT 36,
      cancelled BOOLEAN NOT NULL DEFAULT FALSE,
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS crm_contracts_client_idx ON crm_contracts (client_id)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_jobs (
      id BIGSERIAL PRIMARY KEY,
      staff_id BIGINT REFERENCES crm_staff(id) ON DELETE SET NULL,
      kind TEXT NOT NULL DEFAULT 'install',
      contract_id BIGINT REFERENCES crm_contracts(id) ON DELETE SET NULL,
      customer_name TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      scheduled_at TIMESTAMPTZ,
      status TEXT NOT NULL DEFAULT 'planned',
      note TEXT NOT NULL DEFAULT '',
      result_note TEXT NOT NULL DEFAULT '',
      done_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS crm_jobs_staff_idx ON crm_jobs (staff_id, scheduled_at)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_staff_entries (
      id BIGSERIAL PRIMARY KEY,
      staff_id BIGINT NOT NULL REFERENCES crm_staff(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      entry_date DATE NOT NULL,
      job_id BIGINT REFERENCES crm_jobs(id) ON DELETE SET NULL,
      subject TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      user_name TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS crm_staff_entries_idx ON crm_staff_entries (staff_id, entry_date)");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_cars (
      id BIGSERIAL PRIMARY KEY,
      model TEXT NOT NULL,
      plate TEXT NOT NULL DEFAULT '',
      year INTEGER,
      staff_id BIGINT REFERENCES crm_staff(id) ON DELETE SET NULL,
      osago_until DATE,
      service_until DATE,
      mileage INTEGER,
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`ALTER TABLE crm_orders
    ADD COLUMN IF NOT EXISTS contract_number TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS locality TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS delivery_date DATE,
    ADD COLUMN IF NOT EXISTS install_date DATE`);
  await pool.query("ALTER TABLE crm_contracts ADD COLUMN IF NOT EXISTS supplier_order_no TEXT NOT NULL DEFAULT ''");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_locations (
      id BIGSERIAL PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'warehouse',
      name TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT ''
    )`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_stock (
      id BIGSERIAL PRIMARY KEY,
      location_id BIGINT NOT NULL REFERENCES crm_locations(id),
      order_ref TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      qty INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'in_stock',
      received_at DATE NOT NULL,
      issued_at DATE,
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS crm_stock_loc_idx ON crm_stock (location_id, status)");
}
