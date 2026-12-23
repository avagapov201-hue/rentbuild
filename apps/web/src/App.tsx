import { useEffect, useState, type FormEvent } from 'react';
import { createCommandId } from './command-id';

type ShipmentResponse = {
  warehouse: { code: string; name: string };
  client: { code: string; name: string };
  operator: { code: string; name: string };
  shipment: {
    id: string;
    code: string;
    status: 'prepared' | 'received' | 'putaway_complete';
    expectedQty: number;
    receivedQty: number | null;
    sku: { code: string; name: string };
    receivingLocation: { code: string; name: string };
    targetLocation: { code: string; name: string };
  };
};

type OrderResponse = {
  warehouse: { code: string; name: string };
  client: { code: string; name: string };
  operator: { code: string; name: string };
  order: {
    id: string;
    code: string;
    status: 'open' | 'reserved';
    line: {
      sku: { code: string; name: string };
      requestedQty: number;
      reservedQty: number;
    };
    reservation: { commandId: string; qty: number; status: string } | null;
    placedQty: number;
    availableQty: number;
  };
};

type StockResponse = {
  items: Array<{
    skuCode: string;
    locationCode: string;
    locationName: string;
    qty: number;
    reservedQty: number;
    availableQty: number;
  }>;
};

type OperationsResponse = {
  items: Array<{
    id: string;
    commandId: string;
    type: string;
    qty: number;
    skuCode: string;
    fromLocationCode: string | null;
    toLocationCode: string | null;
    createdAt: string;
  }>;
};

type PickCurrentResponse = {
  packLocation: { code: string; name: string };
  pickable: boolean;
  order: {
    id: string;
    code: string;
    status: string;
    lines: Array<{
      sku: { code: string; name: string };
      requestedQty: number;
      reservedQty: number;
      allocations: Array<{ locationCode: string; qty: number }>;
    }>;
  };
  task: {
    id: string;
    status: string;
    exceptionMessage: string | null;
  } | null;
};

type ReplenishmentResponse = {
  sku: { code: string; name: string };
  rule: {
    mode: 'below_min' | 'order_deficit' | 'manual';
    minQty: number | null;
    targetQty: number;
    sourceStrategy: string;
  } | null;
  tasks: Array<{
    id: string;
    qty: number;
    status: string;
    open: boolean;
    sourceLocationCode: string | null;
    targetLocationCode: string | null;
    exceptionMessage: string | null;
  }>;
};

const apiBase = '/api';

async function readJson<T>(response: Response): Promise<T> {
  const body = (await response.json()) as T & { message?: string };
  if (!response.ok) {
    throw new Error(body.message ?? `Ошибка ${response.status}`);
  }
  return body;
}

export default function App() {
  const [data, setData] = useState<ShipmentResponse | null>(null);
  const [orderData, setOrderData] = useState<OrderResponse | null>(null);
  const [stock, setStock] = useState<StockResponse['items']>([]);
  const [operations, setOperations] = useState<OperationsResponse['items']>([]);
  const [replenishment, setReplenishment] = useState<ReplenishmentResponse | null>(null);
  const [pickData, setPickData] = useState<PickCurrentResponse | null>(null);
  const [pickInputs, setPickInputs] = useState<
    Array<{ skuCode: string; locationCode: string; qty: string }>
  >([]);
  const [actualQty, setActualQty] = useState('');
  const [reserveResult, setReserveResult] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function refresh() {
    const [shipment, order, stockBody, operationsBody, replenishmentBody, pickBody] =
      await Promise.all([
        readJson<ShipmentResponse>(await fetch(`${apiBase}/inbound-shipments/current`)),
        readJson<OrderResponse>(await fetch(`${apiBase}/fbs-orders/current`)),
        readJson<StockResponse>(await fetch(`${apiBase}/stock`)),
        readJson<OperationsResponse>(await fetch(`${apiBase}/operations`)),
        readJson<ReplenishmentResponse>(await fetch(`${apiBase}/replenishments/current`)),
        readJson<PickCurrentResponse>(await fetch(`${apiBase}/picks/current`)),
      ]);
    setData(shipment);
    setOrderData(order);
    setStock(stockBody.items);
    setOperations(operationsBody.items);
    setReplenishment(replenishmentBody);
    setPickData(pickBody);
    setPickInputs(
      pickBody.order.lines.flatMap((line) =>
        line.allocations.map((allocation) => ({
          skuCode: line.sku.code,
          locationCode: allocation.locationCode,
          qty: String(allocation.qty),
        })),
      ),
    );
  }

  useEffect(() => {
    refresh().catch((err: unknown) => {
      setError(err instanceof Error ? err.message : 'Не удалось загрузить данные');
    });
  }, []);

  async function onReceive(event: FormEvent) {
    event.preventDefault();
    if (!data) {
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await readJson(
        await fetch(`${apiBase}/inbound-shipments/${data.shipment.id}/receive`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            commandId: createCommandId(),
            actualQty: Number(actualQty),
          }),
        }),
      );
      setMessage('Приёмка подтверждена');
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Приёмка отклонена');
      await refresh().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function onPutaway() {
    if (!data || data.shipment.receivedQty === null) {
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await readJson(
        await fetch(`${apiBase}/inbound-shipments/${data.shipment.id}/putaway`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            commandId: createCommandId(),
            qty: data.shipment.receivedQty,
          }),
        }),
      );
      setMessage('Товар размещён в ячейке хранения');
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Размещение отклонено');
      await refresh().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function onReserve() {
    if (!orderData) {
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await readJson<{
        qty: number;
        availableQty: number;
        replayed: boolean;
      }>(
        await fetch(`${apiBase}/fbs-orders/${orderData.order.id}/reserve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            commandId: createCommandId(),
            qty: orderData.order.line.requestedQty,
          }),
        }),
      );
      setReserveResult(
        `Резерв ${result.qty} шт. подтверждён. Доступно после резерва: ${result.availableQty} шт.`,
      );
      setMessage('Остаток зарезервирован под тестовый заказ');
      await refresh();
    } catch (err: unknown) {
      setReserveResult('');
      setError(err instanceof Error ? err.message : 'Резерв отклонён');
      await refresh().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function onReservePickOrder() {
    if (!pickData) {
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const qty = pickData.order.lines.reduce((sum, line) => sum + line.requestedQty, 0);
      await readJson(
        await fetch(`${apiBase}/fbs-orders/${pickData.order.id}/reserve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ commandId: createCommandId(), qty }),
        }),
      );
      setMessage('Заказ отбора зарезервирован');
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Резерв заказа отбора отклонён');
      await refresh().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function onConfirmPick() {
    if (!pickData?.task) {
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await readJson<{
        status: string;
        moved: boolean;
        exceptionMessage?: string | null;
      }>(
        await fetch(`${apiBase}/picks/${pickData.task.id}/confirm`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            commandId: createCommandId(),
            picks: pickInputs.map((item) => ({
              skuCode: item.skuCode,
              locationCode: item.locationCode,
              qty: Number(item.qty),
            })),
          }),
        }),
      );
      setMessage(
        result.moved
          ? `Полный отбор проведён в ${pickData.packLocation.code}`
          : result.exceptionMessage ?? 'Отбор отклонён',
      );
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Подтверждение отбора отклонено');
      await refresh().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function onCreateReplenishment() {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await readJson<{
        qty: number;
        status: string;
        exceptionMessage: string | null;
      }>(
        await fetch(`${apiBase}/replenishments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ commandId: createCommandId() }),
        }),
      );
      setMessage(
        result.status === 'exception'
          ? result.exceptionMessage ?? 'Задание пополнения оставлено исключением'
          : `Создано задание пополнения на ${result.qty} шт.`,
      );
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Пополнение отклонено');
      await refresh().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function onConfirmReplenishment(taskId: string) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await readJson<{
        status: string;
        moved: boolean;
        exceptionMessage?: string | null;
      }>(
        await fetch(`${apiBase}/replenishments/${taskId}/confirm`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ commandId: createCommandId() }),
        }),
      );
      setMessage(
        result.moved
          ? 'Пополнение проведено'
          : result.exceptionMessage ?? 'Движение не проведено, задание оставлено исключением',
      );
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Подтверждение пополнения отклонено');
      await refresh().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function onCancelReplenishment(taskId: string) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await readJson(
        await fetch(`${apiBase}/replenishments/${taskId}/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ commandId: createCommandId() }),
        }),
      );
      setMessage('Задание пополнения отменено до проведения');
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Отмена пополнения отклонена');
      await refresh().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>RentBuild</h1>
      <p>Тестовая приёмка, размещение, резерв и пополнение отбора</p>

      {data ? (
        <section>
          <h2>Поставка {data.shipment.code}</h2>
          <p>
            Склад: {data.warehouse.name}. Клиент: {data.client.name}. Оператор:{' '}
            {data.operator.name}.
          </p>
          <p>
            SKU {data.shipment.sku.code}: ожидается {data.shipment.expectedQty} шт.
          </p>
          <p>
            Статус: {data.shipment.status}. Приёмка: {data.shipment.receivingLocation.name}.
            Хранение: {data.shipment.targetLocation.name}.
          </p>

          {data.shipment.status === 'prepared' ? (
            <form onSubmit={onReceive}>
              <label>
                Фактическое количество
                <input
                  inputMode="numeric"
                  value={actualQty}
                  onChange={(event) => setActualQty(event.target.value)}
                />
              </label>
              <button type="submit" disabled={busy}>
                Подтвердить приёмку
              </button>
            </form>
          ) : null}

          {data.shipment.status === 'received' ? (
            <button type="button" onClick={onPutaway} disabled={busy}>
              Переместить в {data.shipment.targetLocation.code}
            </button>
          ) : null}
        </section>
      ) : (
        <p>Загрузка поставки…</p>
      )}

      <section>
        <h2>Тестовый заказ</h2>
        {orderData ? (
          <>
            <p>
              Заказ {orderData.order.code}. Статус: {orderData.order.status}.
            </p>
            <p>
              Строка SKU {orderData.order.line.sku.code}: запрошено{' '}
              {orderData.order.line.requestedQty} шт.
            </p>
            <p>
              Результат резерва:{' '}
              {orderData.order.reservation
                ? `${orderData.order.reservation.qty} шт., ${orderData.order.reservation.status}`
                : 'резерв ещё не создан'}
              .
            </p>
            <p>Оставшийся доступный остаток: {orderData.order.availableQty} шт.</p>
            {orderData.order.status === 'open' ? (
              <button type="button" onClick={onReserve} disabled={busy}>
                Зарезервировать {orderData.order.line.requestedQty} шт.
              </button>
            ) : null}
            {reserveResult ? <p className="ok">{reserveResult}</p> : null}
          </>
        ) : (
          <p>Загрузка заказа…</p>
        )}
      </section>

      <section>
        <h2>Отбор FBS-заказа</h2>
        {pickData ? (
          <>
            <p>
              Заказ {pickData.order.code}. Статус: {pickData.order.status}. Packing:{' '}
              {pickData.packLocation.code}.
            </p>
            {pickData.order.lines.map((line) => (
              <p key={line.sku.code}>
                SKU {line.sku.code}: запрошено {line.requestedQty} шт., резерв {line.reservedQty} шт.
                {line.allocations.length > 0
                  ? ` Ячейки: ${line.allocations
                      .map((allocation) => `${allocation.locationCode} ${allocation.qty}`)
                      .join(', ')}.`
                  : ' Активной allocation нет.'}
              </p>
            ))}
            {pickData.order.status === 'open' ? (
              <button type="button" onClick={onReservePickOrder} disabled={busy}>
                Зарезервировать заказ отбора
              </button>
            ) : null}
            {pickData.pickable && pickData.task ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void onConfirmPick();
                }}
              >
                {pickInputs.map((item, index) => (
                  <p key={`${item.skuCode}-${item.locationCode}`}>
                    <label>
                      SKU
                      <input
                        value={item.skuCode}
                        onChange={(event) =>
                          setPickInputs((current) =>
                            current.map((row, rowIndex) =>
                              rowIndex === index ? { ...row, skuCode: event.target.value } : row,
                            ),
                          )
                        }
                      />
                    </label>{' '}
                    <label>
                      Ячейка
                      <input
                        value={item.locationCode}
                        onChange={(event) =>
                          setPickInputs((current) =>
                            current.map((row, rowIndex) =>
                              rowIndex === index
                                ? { ...row, locationCode: event.target.value }
                                : row,
                            ),
                          )
                        }
                      />
                    </label>{' '}
                    <label>
                      Количество
                      <input
                        inputMode="numeric"
                        value={item.qty}
                        onChange={(event) =>
                          setPickInputs((current) =>
                            current.map((row, rowIndex) =>
                              rowIndex === index ? { ...row, qty: event.target.value } : row,
                            ),
                          )
                        }
                      />
                    </label>
                  </p>
                ))}
                <button type="submit" disabled={busy}>
                  Подтвердить полный отбор
                </button>
              </form>
            ) : null}
            {pickData.task?.status === 'exception' ? (
              <p className="error">{pickData.task.exceptionMessage}</p>
            ) : null}
            {pickData.order.status === 'ready_to_pack' ? (
              <p>Заказ готов к упаковке в {pickData.packLocation.code}. Упаковка не запускается.</p>
            ) : null}
          </>
        ) : (
          <p>Загрузка задания отбора…</p>
        )}
      </section>

      <section>
        <h2>Пополнение ячейки отбора</h2>
        {replenishment ? (
          <>
            <p>
              SKU {replenishment.sku.code}. Режим:{' '}
              {replenishment.rule ? replenishment.rule.mode : 'правило не задано'}. Цель:{' '}
              {replenishment.rule ? replenishment.rule.targetQty : '—'} шт.
            </p>
            <button type="button" onClick={onCreateReplenishment} disabled={busy}>
              Создать задание пополнения
            </button>
            {replenishment.tasks.length === 0 ? (
              <p>Заданий пополнения пока нет.</p>
            ) : (
              <ul>
                {replenishment.tasks.map((task) => (
                  <li key={task.id}>
                    {task.qty} шт., {task.status}
                    {task.sourceLocationCode ? `, из ${task.sourceLocationCode}` : ''}
                    {task.targetLocationCode ? `, в ${task.targetLocationCode}` : ''}
                    {task.exceptionMessage ? `. ${task.exceptionMessage}` : ''}
                    {task.open ? (
                      <>
                        {' '}
                        <button
                          type="button"
                          onClick={() => onConfirmReplenishment(task.id)}
                          disabled={busy}
                        >
                          Подтвердить
                        </button>{' '}
                        <button
                          type="button"
                          onClick={() => onCancelReplenishment(task.id)}
                          disabled={busy}
                        >
                          Отменить
                        </button>
                      </>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <p>Загрузка пополнения…</p>
        )}
      </section>

      {message ? <p className="ok">{message}</p> : null}
      {error ? <p className="error">{error}</p> : null}

      <section>
        <h2>Остаток по локациям</h2>
        <table>
          <thead>
            <tr>
              <th>SKU</th>
              <th>Локация</th>
              <th>Кол-во</th>
              <th>Резерв</th>
              <th>Доступно</th>
            </tr>
          </thead>
          <tbody>
            {stock.map((item) => (
              <tr key={`${item.skuCode}-${item.locationCode}`}>
                <td>{item.skuCode}</td>
                <td>
                  {item.locationName} ({item.locationCode})
                </td>
                <td>{item.qty}</td>
                <td>{item.reservedQty}</td>
                <td>{item.availableQty}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2>Журнал подтверждённых операций</h2>
        {operations.length === 0 ? (
          <p>Подтверждённых операций пока нет.</p>
        ) : (
          <ul>
            {operations.map((item) => (
              <li key={item.id}>
                {item.type}: {item.skuCode}, {item.qty} шт.
                {item.fromLocationCode ? `, из ${item.fromLocationCode}` : ''}
                {item.toLocationCode ? `, в ${item.toLocationCode}` : ''}
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
