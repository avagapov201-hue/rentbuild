export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS warehouses (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS operators (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS skus (
  id uuid PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES clients(id),
  code text NOT NULL UNIQUE,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS locations (
  id uuid PRIMARY KEY,
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('receiving', 'storage', 'hold', 'pick', 'quarantine', 'pack')),
  zone text,
  proximity integer NOT NULL DEFAULT 100,
  capacity integer NOT NULL DEFAULT 0 CHECK (capacity >= 0),
  active boolean NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS inbound_shipments (
  id uuid PRIMARY KEY,
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  client_id uuid NOT NULL REFERENCES clients(id),
  sku_id uuid NOT NULL REFERENCES skus(id),
  receiving_location_id uuid NOT NULL REFERENCES locations(id),
  target_location_id uuid NOT NULL REFERENCES locations(id),
  code text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('prepared', 'received', 'putaway_complete')),
  expected_qty integer NOT NULL CHECK (expected_qty > 0),
  received_qty integer CHECK (received_qty IS NULL OR received_qty > 0)
);

CREATE TABLE IF NOT EXISTS stock_balances (
  sku_id uuid NOT NULL REFERENCES skus(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  qty integer NOT NULL CHECK (qty >= 0),
  PRIMARY KEY (sku_id, location_id)
);

CREATE TABLE IF NOT EXISTS operations (
  id uuid PRIMARY KEY,
  command_id text NOT NULL UNIQUE,
  type text NOT NULL CHECK (type IN ('receive', 'putaway', 'replenish', 'replenish_reverse', 'pick')),
  shipment_id uuid REFERENCES inbound_shipments(id),
  sku_id uuid NOT NULL REFERENCES skus(id),
  qty integer NOT NULL CHECK (qty > 0),
  from_location_id uuid REFERENCES locations(id),
  to_location_id uuid REFERENCES locations(id),
  operator_id uuid NOT NULL REFERENCES operators(id),
  replenishment_task_id uuid,
  reverses_operation_id uuid,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fbs_orders (
  id uuid PRIMARY KEY,
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  client_id uuid NOT NULL REFERENCES clients(id),
  code text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('open', 'reserved', 'ready_to_pack')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fbs_order_lines (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES fbs_orders(id),
  sku_id uuid NOT NULL REFERENCES skus(id),
  requested_qty integer NOT NULL CHECK (requested_qty > 0),
  reserved_qty integer NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0),
  UNIQUE (order_id, sku_id)
);

CREATE TABLE IF NOT EXISTS stock_reservations (
  id uuid PRIMARY KEY,
  command_id text NOT NULL UNIQUE,
  order_id uuid NOT NULL REFERENCES fbs_orders(id),
  order_line_id uuid NOT NULL REFERENCES fbs_order_lines(id),
  sku_id uuid NOT NULL REFERENCES skus(id),
  qty integer NOT NULL CHECK (qty > 0),
  operator_id uuid NOT NULL REFERENCES operators(id),
  status text NOT NULL CHECK (status IN ('active', 'consumed')),
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sku_replenishment_rules (
  sku_id uuid PRIMARY KEY REFERENCES skus(id),
  mode text NOT NULL CHECK (mode IN ('order_deficit', 'below_min', 'manual')),
  min_qty integer CHECK (min_qty IS NULL OR min_qty >= 0),
  target_qty integer NOT NULL CHECK (target_qty >= 0),
  source_strategy text NOT NULL CHECK (source_strategy IN ('lot_expiry', 'proximity', 'fixed_priority')),
  CHECK (
    (mode = 'below_min' AND min_qty IS NOT NULL AND target_qty >= min_qty)
    OR (mode <> 'below_min')
  )
);

CREATE TABLE IF NOT EXISTS sku_pick_priorities (
  sku_id uuid NOT NULL REFERENCES skus(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  priority integer NOT NULL CHECK (priority > 0),
  PRIMARY KEY (sku_id, location_id),
  UNIQUE (sku_id, priority)
);

CREATE TABLE IF NOT EXISTS sku_source_priorities (
  sku_id uuid NOT NULL REFERENCES skus(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  priority integer NOT NULL CHECK (priority > 0),
  PRIMARY KEY (sku_id, location_id),
  UNIQUE (sku_id, priority)
);

CREATE TABLE IF NOT EXISTS sku_pick_compat (
  sku_id uuid NOT NULL REFERENCES skus(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  PRIMARY KEY (sku_id, location_id)
);

CREATE TABLE IF NOT EXISTS stock_lots (
  id uuid PRIMARY KEY,
  sku_id uuid NOT NULL REFERENCES skus(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  lot_code text NOT NULL,
  expires_on date,
  quality text NOT NULL CHECK (quality IN ('good', 'hold', 'quarantine')),
  qty integer NOT NULL CHECK (qty >= 0),
  UNIQUE (sku_id, location_id, lot_code, quality)
);

CREATE TABLE IF NOT EXISTS pick_reservations (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES fbs_orders(id),
  sku_id uuid NOT NULL REFERENCES skus(id),
  location_id uuid NOT NULL REFERENCES locations(id),
  qty integer NOT NULL CHECK (qty > 0),
  status text NOT NULL CHECK (status IN ('active', 'consumed')),
  UNIQUE (order_id, sku_id, location_id)
);

CREATE TABLE IF NOT EXISTS replenishment_tasks (
  id uuid PRIMARY KEY,
  command_id text NOT NULL UNIQUE,
  sku_id uuid NOT NULL REFERENCES skus(id),
  mode text NOT NULL CHECK (mode IN ('order_deficit', 'below_min', 'manual')),
  order_id uuid REFERENCES fbs_orders(id),
  qty integer NOT NULL CHECK (qty > 0),
  source_location_id uuid REFERENCES locations(id),
  target_location_id uuid REFERENCES locations(id),
  status text NOT NULL CHECK (status IN ('open', 'exception', 'completed', 'cancelled')),
  exception_code text,
  exception_message text,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS replenishment_commands (
  command_id text PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES replenishment_tasks(id),
  action text NOT NULL CHECK (action IN ('create', 'confirm', 'cancel', 'reverse')),
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reserve_commands (
  command_id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES fbs_orders(id),
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS picking_tasks (
  id uuid PRIMARY KEY,
  command_id text NOT NULL UNIQUE,
  order_id uuid NOT NULL REFERENCES fbs_orders(id),
  status text NOT NULL CHECK (status IN ('open', 'exception', 'completed')),
  exception_code text,
  exception_message text,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS picking_one_open_order
  ON picking_tasks (order_id)
  WHERE status IN ('open', 'exception');

CREATE TABLE IF NOT EXISTS picking_commands (
  command_id text PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES picking_tasks(id),
  action text NOT NULL CHECK (action IN ('create', 'confirm')),
  payload_fingerprint text,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;
