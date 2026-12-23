import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { AppModule } from '../app.module';
import { DatabaseService } from '../db/database.service';
import { assertDisposableTestDatabaseUrl } from '../db/disposable-database-url';
import { SYNTHETIC } from '../db/ids';

describe('synthetic fbs picking', () => {
  let app: INestApplication;
  let db: DatabaseService;

  beforeAll(async () => {
    assertDisposableTestDatabaseUrl(process.env.DATABASE_URL);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    db = app.get(DatabaseService);
  });

  beforeEach(async () => {
    await db.resetSyntheticState();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  async function setBalance(skuId: string, locationId: string, qty: number): Promise<void> {
    await db.query(
      `INSERT INTO stock_balances (sku_id, location_id, qty)
       VALUES ($1, $2, $3)
       ON CONFLICT (sku_id, location_id) DO UPDATE SET qty = EXCLUDED.qty`,
      [skuId, locationId, qty],
    );
  }

  async function setLot(
    skuId: string,
    locationId: string,
    lotCode: string,
    qty: number,
    quality: 'good' | 'hold' | 'quarantine' = 'good',
    expiresOn = '2027-01-01',
  ): Promise<void> {
    await db.query(
      `INSERT INTO stock_lots (id, sku_id, location_id, lot_code, expires_on, quality, qty)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (sku_id, location_id, lot_code, quality)
       DO UPDATE SET qty = EXCLUDED.qty, expires_on = EXCLUDED.expires_on`,
      [randomUUID(), skuId, locationId, lotCode, expiresOn, quality, qty],
    );
  }

  async function lotSnapshot() {
    const lots = await db.query<{
      sku_id: string;
      location_id: string;
      lot_code: string;
      quality: string;
      qty: number;
    }>(
      `SELECT sku_id, location_id, lot_code, quality, qty
       FROM stock_lots
       ORDER BY sku_id, location_id, lot_code, quality`,
    );
    return lots.rows.map((row) => ({
      sku_id: row.sku_id,
      location_id: row.location_id,
      lot_code: row.lot_code,
      quality: row.quality,
      qty: Number(row.qty),
    }));
  }

  async function lotQtyAt(
    skuId: string,
    locationId: string,
    lotCode: string,
    quality = 'good',
  ): Promise<number> {
    const result = await db.query<{ qty: number }>(
      `SELECT qty FROM stock_lots
       WHERE sku_id = $1 AND location_id = $2 AND lot_code = $3 AND quality = $4`,
      [skuId, locationId, lotCode, quality],
    );
    return result.rows[0] ? Number(result.rows[0].qty) : 0;
  }

  async function snapshot() {
    const balances = await db.query<{ sku_id: string; location_id: string; qty: number }>(
      `SELECT sku_id, location_id, qty FROM stock_balances ORDER BY sku_id, location_id`,
    );
    const pickReservations = await db.query<{
      sku_id: string;
      location_id: string;
      qty: number;
      status: string;
    }>(
      `SELECT sku_id, location_id, qty, status
       FROM pick_reservations
       WHERE order_id = $1
       ORDER BY sku_id, location_id`,
      [SYNTHETIC.pickOrderId],
    );
    const stockReservations = await db.query<{ sku_id: string; qty: number; status: string }>(
      `SELECT sku_id, qty, status
       FROM stock_reservations
       WHERE order_id = $1
       ORDER BY sku_id`,
      [SYNTHETIC.pickOrderId],
    );
    const operations = await db.query<{ type: string; qty: number; command_id: string }>(
      `SELECT type, qty, command_id FROM operations ORDER BY created_at, id`,
    );
    return {
      balances: balances.rows.map((row) => ({
        sku_id: row.sku_id,
        location_id: row.location_id,
        qty: Number(row.qty),
      })),
      pickReservations: pickReservations.rows.map((row) => ({
        sku_id: row.sku_id,
        location_id: row.location_id,
        qty: Number(row.qty),
        status: row.status,
      })),
      stockReservations: stockReservations.rows.map((row) => ({
        sku_id: row.sku_id,
        qty: Number(row.qty),
        status: row.status,
      })),
      operations: operations.rows.map((row) => ({
        type: row.type,
        qty: Number(row.qty),
        command_id: row.command_id,
      })),
    };
  }

  async function qtyAt(skuId: string, locationId: string): Promise<number> {
    const result = await db.query<{ qty: number }>(
      `SELECT qty FROM stock_balances WHERE sku_id = $1 AND location_id = $2`,
      [skuId, locationId],
    );
    return result.rows[0] ? Number(result.rows[0].qty) : 0;
  }

  async function reservePickOrder(): Promise<void> {
    await setBalance(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId, 6);
    await setBalance(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId, 4);
    await request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.pickOrderId}/reserve`)
      .send({
        commandId: 'cmd-pick-reserve',
        qty: SYNTHETIC.pickOrderSku1Qty + SYNTHETIC.pickOrderSku2Qty,
      })
      .expect(201);
  }

  async function seedCoveringLotsForReservedOrder(): Promise<void> {
    await setLot(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId, 'LOT-PICK-001', 6);
    await setLot(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId, 'LOT-PICK-002', 4);
  }

  async function currentTaskId(): Promise<string> {
    const current = await request(app.getHttpServer()).get('/picks/current').expect(200);
    expect(current.body.pickable).toBe(true);
    expect(current.body.task.id).toBeTruthy();
    return current.body.task.id as string;
  }

  function fullPicks() {
    return [
      {
        skuCode: SYNTHETIC.skuCode,
        locationCode: SYNTHETIC.pickLocationACode,
        qty: SYNTHETIC.pickOrderSku1Qty,
      },
      {
        skuCode: SYNTHETIC.sku2Code,
        locationCode: SYNTHETIC.pickLocationACode,
        qty: SYNTHETIC.pickOrderSku2Qty,
      },
    ];
  }

  it('picks a reserved two-SKU order into PACK-01 and consumes allocations', async () => {
    await reservePickOrder();
    await seedCoveringLotsForReservedOrder();
    const before = await snapshot();
    const taskId = await currentTaskId();

    const confirmed = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({ commandId: 'cmd-pick-full', picks: fullPicks() })
      .expect(201);

    expect(confirmed.body.status).toBe('ready_to_pack');
    expect(confirmed.body.moved).toBe(true);
    expect(confirmed.body.packLocationCode).toBe(SYNTHETIC.packLocationCode);
    expect(confirmed.body.replayed).toBe(false);

    const current = await request(app.getHttpServer()).get('/picks/current').expect(200);
    expect(current.body.order.status).toBe('ready_to_pack');
    expect(current.body.pickable).toBe(false);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId)).toBe(
      6 - SYNTHETIC.pickOrderSku1Qty,
    );
    expect(await qtyAt(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId)).toBe(
      4 - SYNTHETIC.pickOrderSku2Qty,
    );
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(SYNTHETIC.pickOrderSku1Qty);
    expect(await qtyAt(SYNTHETIC.sku2Id, SYNTHETIC.packLocationId)).toBe(SYNTHETIC.pickOrderSku2Qty);

    const after = await snapshot();
    expect(after.pickReservations.every((row) => row.status === 'consumed')).toBe(true);
    expect(after.stockReservations.every((row) => row.status === 'consumed')).toBe(true);
    expect(after.operations.filter((row) => row.type === 'pick')).toHaveLength(2);
    expect(before.operations).toHaveLength(0);
  });

  it('picks a split line only from its two allocated cells and ignores free stock in a third cell', async () => {
    await db.query(`UPDATE fbs_order_lines SET requested_qty = 9 WHERE id = $1`, [
      SYNTHETIC.pickOrderLine1Id,
    ]);
    await setBalance(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId, 5);
    await setBalance(SYNTHETIC.skuId, SYNTHETIC.pickLocationBId, 6);
    await setBalance(SYNTHETIC.skuId, SYNTHETIC.pickLocationCId, 4);
    await setBalance(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId, 3);
    await setLot(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId, 'LOT-SPLIT-A', 5);
    await setLot(SYNTHETIC.skuId, SYNTHETIC.pickLocationBId, 'LOT-SPLIT-B', 6);
    await setLot(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId, 'LOT-PICK-002', 3);
    await request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.pickOrderId}/reserve`)
      .send({ commandId: 'cmd-pick-split-reserve', qty: 9 + SYNTHETIC.pickOrderSku2Qty })
      .expect(201);

    const current = await request(app.getHttpServer()).get('/picks/current').expect(200);
    const sku1 = current.body.order.lines.find(
      (line: { sku: { code: string } }) => line.sku.code === SYNTHETIC.skuCode,
    );
    expect(sku1.allocations).toEqual([
      { locationCode: SYNTHETIC.pickLocationACode, qty: 5 },
      { locationCode: SYNTHETIC.pickLocationBCode, qty: 4 },
    ]);

    const foreign = await request(app.getHttpServer())
      .post(`/picks/${current.body.task.id}/confirm`)
      .send({
        commandId: 'cmd-pick-foreign-cell',
        picks: [
          { skuCode: SYNTHETIC.skuCode, locationCode: SYNTHETIC.pickLocationACode, qty: 5 },
          { skuCode: SYNTHETIC.skuCode, locationCode: SYNTHETIC.pickLocationCCode, qty: 4 },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(409);
    expect(foreign.body.error).toBe('pick_cell_mismatch');
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationCId)).toBe(4);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(0);

    const confirmed = await request(app.getHttpServer())
      .post(`/picks/${current.body.task.id}/confirm`)
      .send({
        commandId: 'cmd-pick-split-ok',
        picks: [
          { skuCode: SYNTHETIC.skuCode, locationCode: SYNTHETIC.pickLocationACode, qty: 5 },
          { skuCode: SYNTHETIC.skuCode, locationCode: SYNTHETIC.pickLocationBCode, qty: 4 },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(201);

    expect(confirmed.body.moved).toBe(true);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId)).toBe(0);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationBId)).toBe(2);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationCId)).toBe(4);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(9);
  });

  it('rejects a wrong SKU without changing balances, allocations or the journal', async () => {
    await reservePickOrder();
    const taskId = await currentTaskId();
    const before = await snapshot();

    const response = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({
        commandId: 'cmd-pick-wrong-sku',
        picks: [
          {
            skuCode: 'SKU-UNKNOWN',
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku1Qty,
          },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(409);

    expect(response.body.error).toBe('pick_sku_mismatch');
    expect(await snapshot()).toEqual(before);
  });

  it('rejects an unassigned cell even when it has free stock', async () => {
    await reservePickOrder();
    await setBalance(SYNTHETIC.skuId, SYNTHETIC.pickLocationBId, 8);
    const taskId = await currentTaskId();
    const before = await snapshot();

    const response = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({
        commandId: 'cmd-pick-wrong-cell',
        picks: [
          {
            skuCode: SYNTHETIC.skuCode,
            locationCode: SYNTHETIC.pickLocationBCode,
            qty: SYNTHETIC.pickOrderSku1Qty,
          },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(409);

    expect(response.body.error).toBe('pick_cell_mismatch');
    expect(await snapshot()).toEqual(before);
  });

  it('rejects over-pick without consuming free or reserved stock', async () => {
    await reservePickOrder();
    const taskId = await currentTaskId();
    const before = await snapshot();

    const response = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({
        commandId: 'cmd-pick-over',
        picks: [
          {
            skuCode: SYNTHETIC.skuCode,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku1Qty + 1,
          },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(409);

    expect(response.body.error).toBe('pick_over_qty');
    expect(await snapshot()).toEqual(before);
  });

  it('rejects a short line, keeps the reservation and marks the task as exception', async () => {
    await reservePickOrder();
    const taskId = await currentTaskId();
    const before = await snapshot();

    const response = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({
        commandId: 'cmd-pick-short',
        picks: [
          {
            skuCode: SYNTHETIC.skuCode,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku1Qty - 1,
          },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(201);

    expect(response.body.status).toBe('exception');
    expect(response.body.moved).toBe(false);
    expect(response.body.exceptionCode).toBe('pick_shortage');

    const after = await snapshot();
    expect(after.balances).toEqual(before.balances);
    expect(after.pickReservations).toEqual(before.pickReservations);
    expect(after.stockReservations).toEqual(before.stockReservations);
    expect(after.operations).toEqual(before.operations);
    expect(after.pickReservations.every((row) => row.status === 'active')).toBe(true);

    const current = await request(app.getHttpServer()).get('/picks/current').expect(200);
    expect(current.body.order.status).toBe('reserved');
    expect(current.body.task.status).toBe('exception');
  });

  it('replays the same confirm command without a second movement or allocation consume', async () => {
    await reservePickOrder();
    await seedCoveringLotsForReservedOrder();
    const taskId = await currentTaskId();
    const payload = { commandId: 'cmd-pick-replay', picks: fullPicks() };

    const first = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(payload)
      .expect(201);
    const afterFirst = await snapshot();
    const replay = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(payload)
      .expect(201);

    expect(first.body.replayed).toBe(false);
    expect(replay.body.replayed).toBe(true);
    expect(await snapshot()).toEqual(afterFirst);
    expect(afterFirst.operations.filter((row) => row.type === 'pick')).toHaveLength(2);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(SYNTHETIC.pickOrderSku1Qty);
  });

  it('returns 409 when the same confirm commandId is reused with different picks', async () => {
    await reservePickOrder();
    await seedCoveringLotsForReservedOrder();
    const taskId = await currentTaskId();
    const payload = { commandId: 'cmd-pick-replay-mismatch', picks: fullPicks() };

    const first = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(payload)
      .expect(201);
    expect(first.body.replayed).toBe(false);
    const afterFirst = await snapshot();

    const mismatch = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({
        commandId: payload.commandId,
        picks: [
          {
            skuCode: SYNTHETIC.skuCode,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku1Qty - 1,
          },
          {
            skuCode: SYNTHETIC.sku2Code,
            locationCode: SYNTHETIC.pickLocationACode,
            qty: SYNTHETIC.pickOrderSku2Qty,
          },
        ],
      })
      .expect(409);

    expect(mismatch.body.error).toBe('command_conflict');
    expect(await snapshot()).toEqual(afterFirst);
    expect(afterFirst.operations.filter((row) => row.type === 'pick')).toHaveLength(2);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(SYNTHETIC.pickOrderSku1Qty);

    const replay = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(payload)
      .expect(201);
    expect(replay.body.replayed).toBe(true);
    expect(await snapshot()).toEqual(afterFirst);
  });

  it('returns 409 when a shortage commandId is reused with different picks', async () => {
    await reservePickOrder();
    const taskId = await currentTaskId();
    const shortagePayload = {
      commandId: 'cmd-pick-short-mismatch',
      picks: [
        {
          skuCode: SYNTHETIC.skuCode,
          locationCode: SYNTHETIC.pickLocationACode,
          qty: SYNTHETIC.pickOrderSku1Qty - 1,
        },
        {
          skuCode: SYNTHETIC.sku2Code,
          locationCode: SYNTHETIC.pickLocationACode,
          qty: SYNTHETIC.pickOrderSku2Qty,
        },
      ],
    };

    await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(shortagePayload)
      .expect(201);
    const afterShortage = await snapshot();

    const mismatch = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({ commandId: shortagePayload.commandId, picks: fullPicks() })
      .expect(409);
    expect(mismatch.body.error).toBe('command_conflict');
    expect(await snapshot()).toEqual(afterShortage);

    const replay = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(shortagePayload)
      .expect(201);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.status).toBe('exception');
    expect(await snapshot()).toEqual(afterShortage);
  });

  it('replays a concurrent identical confirm with the original result and one movement', async () => {
    await reservePickOrder();
    await seedCoveringLotsForReservedOrder();
    const taskId = await currentTaskId();
    const payload = { commandId: 'cmd-pick-concurrent-same', picks: fullPicks() };

    const [first, second] = await Promise.all([
      request(app.getHttpServer()).post(`/picks/${taskId}/confirm`).send(payload),
      request(app.getHttpServer()).post(`/picks/${taskId}/confirm`).send(payload),
    ]);

    expect([first.status, second.status].sort()).toEqual([201, 201]);
    const bodies = [first.body, second.body];
    expect(bodies.filter((body) => body.replayed === false)).toHaveLength(1);
    expect(bodies.filter((body) => body.replayed === true)).toHaveLength(1);
    expect(first.body.status).toBe('ready_to_pack');
    expect(second.body.status).toBe('ready_to_pack');
    expect(first.body.moved).toBe(true);
    expect(second.body.moved).toBe(true);

    const after = await snapshot();
    expect(after.operations.filter((row) => row.type === 'pick')).toHaveLength(2);
    expect(after.pickReservations.every((row) => row.status === 'consumed')).toBe(true);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(SYNTHETIC.pickOrderSku1Qty);
    expect(await qtyAt(SYNTHETIC.sku2Id, SYNTHETIC.packLocationId)).toBe(SYNTHETIC.pickOrderSku2Qty);

    const sequential = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(payload)
      .expect(201);
    expect(sequential.body.replayed).toBe(true);
    expect(await snapshot()).toEqual(after);
  });

  it('returns 409 for a concurrent confirm with a different payload and keeps one outcome', async () => {
    await reservePickOrder();
    await seedCoveringLotsForReservedOrder();
    const taskId = await currentTaskId();
    const commandId = 'cmd-pick-concurrent-mismatch';
    const fullPayload = { commandId, picks: fullPicks() };
    const shortPayload = {
      commandId,
      picks: [
        {
          skuCode: SYNTHETIC.skuCode,
          locationCode: SYNTHETIC.pickLocationACode,
          qty: SYNTHETIC.pickOrderSku1Qty - 1,
        },
        {
          skuCode: SYNTHETIC.sku2Code,
          locationCode: SYNTHETIC.pickLocationACode,
          qty: SYNTHETIC.pickOrderSku2Qty,
        },
      ],
    };

    const [fullResponse, shortResponse] = await Promise.all([
      request(app.getHttpServer()).post(`/picks/${taskId}/confirm`).send(fullPayload),
      request(app.getHttpServer()).post(`/picks/${taskId}/confirm`).send(shortPayload),
    ]);

    const responses = [fullResponse, shortResponse];
    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 409)).toHaveLength(1);
    const winner = responses.find((response) => response.status === 201);
    const conflict = responses.find((response) => response.status === 409);
    expect(winner?.body.replayed).toBe(false);
    expect(conflict?.body.error).toBe('command_conflict');

    const after = await snapshot();
    if (winner?.body.moved) {
      expect(after.operations.filter((row) => row.type === 'pick')).toHaveLength(2);
      expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(SYNTHETIC.pickOrderSku1Qty);
      expect(after.pickReservations.every((row) => row.status === 'consumed')).toBe(true);
    } else {
      expect(winner?.body.status).toBe('exception');
      expect(after.operations.filter((row) => row.type === 'pick')).toHaveLength(0);
      expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(0);
      expect(after.pickReservations.every((row) => row.status === 'active')).toBe(true);
    }

    const winnerPayload = winner?.body.moved ? fullPayload : shortPayload;
    const loserPayload = winner?.body.moved ? shortPayload : fullPayload;
    const replay = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(winnerPayload)
      .expect(201);
    expect(replay.body.replayed).toBe(true);
    const mismatch = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send(loserPayload)
      .expect(409);
    expect(mismatch.body.error).toBe('command_conflict');
    expect(await snapshot()).toEqual(after);
  });

  it('moves matching lot quantities into PACK-01 on a full pick', async () => {
    await reservePickOrder();
    await setLot(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId, 'LOT-PICK-001', 6);
    await setLot(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId, 'LOT-PICK-002', 4);
    const taskId = await currentTaskId();

    const confirmed = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({ commandId: 'cmd-pick-lots-ok', picks: fullPicks() })
      .expect(201);

    expect(confirmed.body.moved).toBe(true);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId)).toBe(
      6 - SYNTHETIC.pickOrderSku1Qty,
    );
    expect(await qtyAt(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId)).toBe(
      4 - SYNTHETIC.pickOrderSku2Qty,
    );
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(SYNTHETIC.pickOrderSku1Qty);
    expect(await qtyAt(SYNTHETIC.sku2Id, SYNTHETIC.packLocationId)).toBe(SYNTHETIC.pickOrderSku2Qty);
    expect(await lotQtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId, 'LOT-PICK-001')).toBe(
      6 - SYNTHETIC.pickOrderSku1Qty,
    );
    expect(await lotQtyAt(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId, 'LOT-PICK-002')).toBe(
      4 - SYNTHETIC.pickOrderSku2Qty,
    );
    expect(await lotQtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId, 'LOT-PICK-001')).toBe(
      SYNTHETIC.pickOrderSku1Qty,
    );
    expect(await lotQtyAt(SYNTHETIC.sku2Id, SYNTHETIC.packLocationId, 'LOT-PICK-002')).toBe(
      SYNTHETIC.pickOrderSku2Qty,
    );
    const after = await snapshot();
    expect(after.operations.filter((row) => row.type === 'pick')).toHaveLength(2);
    expect(after.pickReservations.every((row) => row.status === 'consumed')).toBe(true);
  });

  it('rejects insufficient lot coverage without changing balances, lots, reservations or the journal', async () => {
    await reservePickOrder();
    await setLot(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId, 'LOT-PICK-SHORT', 2);
    await setLot(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId, 'LOT-PICK-002', 4);
    const taskId = await currentTaskId();
    const before = await snapshot();
    const beforeLots = await lotSnapshot();

    const response = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({ commandId: 'cmd-pick-lots-short', picks: fullPicks() })
      .expect(409);

    expect(response.body.error).toBe('insufficient_lot_qty');
    expect(await snapshot()).toEqual(before);
    expect(await lotSnapshot()).toEqual(beforeLots);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId)).toBe(6);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(0);
    expect(await lotQtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId, 'LOT-PICK-SHORT')).toBe(2);
    expect(await lotQtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId, 'LOT-PICK-SHORT')).toBe(0);

    const current = await request(app.getHttpServer()).get('/picks/current').expect(200);
    expect(current.body.order.status).toBe('reserved');
    expect(current.body.task.status).toBe('open');
    expect(before.pickReservations.every((row) => row.status === 'active')).toBe(true);
    expect(before.operations).toHaveLength(0);
  });

  it('rejects a full pick when source stock exists without lot rows and leaves all snapshots unchanged', async () => {
    await reservePickOrder();
    const taskId = await currentTaskId();
    const before = await snapshot();
    const beforeLots = await lotSnapshot();
    expect(beforeLots).toEqual([]);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId)).toBeGreaterThan(0);
    expect(await qtyAt(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId)).toBeGreaterThan(0);

    const response = await request(app.getHttpServer())
      .post(`/picks/${taskId}/confirm`)
      .send({ commandId: 'cmd-pick-no-lots', picks: fullPicks() })
      .expect(409);

    expect(response.body.error).toBe('insufficient_lot_qty');
    expect(await snapshot()).toEqual(before);
    expect(await lotSnapshot()).toEqual(beforeLots);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.pickLocationAId)).toBe(6);
    expect(await qtyAt(SYNTHETIC.sku2Id, SYNTHETIC.pickLocationAId)).toBe(4);
    expect(await qtyAt(SYNTHETIC.skuId, SYNTHETIC.packLocationId)).toBe(0);
    expect(await qtyAt(SYNTHETIC.sku2Id, SYNTHETIC.packLocationId)).toBe(0);

    const current = await request(app.getHttpServer()).get('/picks/current').expect(200);
    expect(current.body.order.status).toBe('reserved');
    expect(current.body.task.status).toBe('open');
    expect(before.pickReservations.every((row) => row.status === 'active')).toBe(true);
    expect(before.stockReservations.every((row) => row.status === 'active')).toBe(true);
    expect(before.operations).toHaveLength(0);
  });
});
