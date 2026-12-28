import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { createCommandId } from './command-id';
import {
  allocationSignature,
  confirmPayloadFingerprint,
  currentStepLabel,
  draftsToConfirmPicks,
  findShortageLines,
  flattenPickAllocations,
  shortageConfirmLabel,
  SHORTAGE_DETAILS_UNAVAILABLE,
  type PickDraft,
  type PickOrderLine,
  type PickStepKind,
  validateCellStep,
  validateQtyStep,
  validateSkuStep,
} from './current-pick';

export type CurrentPickView = {
  warehouse?: { code: string; name: string };
  packLocation: { code: string; name: string };
  pickable: boolean;
  order: {
    id: string;
    code: string;
    status: string;
    lines: PickOrderLine[];
  };
  task: {
    id: string;
    status: string;
    exceptionMessage: string | null;
  } | null;
};

export type ConfirmPickResult =
  | { ok: true; outcome: 'full' }
  | { ok: true; outcome: 'shortage'; message: string }
  | { ok: false; message: string };

type CurrentPickFlowProps = {
  pickData: CurrentPickView;
  busy: boolean;
  onReserve: () => Promise<void>;
  onConfirm: (picks: PickDraft[], commandId: string) => Promise<ConfirmPickResult>;
};

const STEPS: PickStepKind[] = ['cell', 'sku', 'qty'];

export default function CurrentPickFlow({
  pickData,
  busy,
  onReserve,
  onConfirm,
}: CurrentPickFlowProps) {
  const targets = useMemo(
    () => flattenPickAllocations(pickData.order.lines),
    [pickData.order.lines],
  );
  const signature = `${pickData.task?.id ?? 'none'}:${pickData.task?.status ?? 'none'}:${pickData.order.status}:${allocationSignature(targets)}`;

  const [allocationIndex, setAllocationIndex] = useState(0);
  const [step, setStep] = useState<PickStepKind>('cell');
  const [input, setInput] = useState('');
  const [drafts, setDrafts] = useState<PickDraft[]>([]);
  const [localError, setLocalError] = useState('');
  const [confirmError, setConfirmError] = useState('');
  const [shortageNotice, setShortageNotice] = useState('');
  const [commandId, setCommandId] = useState<string | null>(null);
  const [commandFingerprint, setCommandFingerprint] = useState<string | null>(null);

  const stopped =
    pickData.task?.status === 'exception' || pickData.order.status === 'ready_to_pack';

  useEffect(() => {
    setAllocationIndex(0);
    setStep(targets.length > 0 ? 'cell' : 'confirm');
    setInput('');
    setDrafts([]);
    setLocalError('');
    setConfirmError('');
    if (stopped) {
      setCommandId(null);
      setCommandFingerprint(null);
      return;
    }
    setShortageNotice('');
    setCommandId(null);
    setCommandFingerprint(null);
  }, [signature, stopped, targets.length]);

  const currentTarget = targets[allocationIndex] ?? null;
  const identifying =
    !stopped && pickData.pickable && pickData.task?.status === 'open' && currentTarget;
  const readyToConfirm =
    !stopped &&
    pickData.pickable &&
    pickData.task?.status === 'open' &&
    targets.length > 0 &&
    drafts.length === targets.length &&
    step === 'confirm';
  const shortageLines = findShortageLines(drafts, targets);
  const hasShortage = shortageLines.length > 0;

  function resetCommandIfPayloadChanged(nextDrafts: PickDraft[]) {
    const nextFingerprint = confirmPayloadFingerprint(draftsToConfirmPicks(nextDrafts));
    if (commandFingerprint && commandFingerprint !== nextFingerprint) {
      setCommandId(null);
      setCommandFingerprint(null);
    }
  }

  function onStepSubmit(event: FormEvent) {
    event.preventDefault();
    if (!currentTarget || busy || stopped) {
      return;
    }
    setConfirmError('');

    if (step === 'cell') {
      const error = validateCellStep(input, currentTarget);
      if (error) {
        setLocalError(error);
        return;
      }
      setLocalError('');
      setInput('');
      setStep('sku');
      return;
    }

    if (step === 'sku') {
      const error = validateSkuStep(input, currentTarget);
      if (error) {
        setLocalError(error);
        return;
      }
      setLocalError('');
      setInput('');
      setStep('qty');
      return;
    }

    if (step === 'qty') {
      const error = validateQtyStep(input, currentTarget);
      if (error) {
        setLocalError(error);
        return;
      }
      const qty = Number(input.trim());
      const nextDrafts = [
        ...drafts,
        {
          skuCode: currentTarget.skuCode,
          locationCode: currentTarget.locationCode,
          qty,
        },
      ];
      resetCommandIfPayloadChanged(nextDrafts);
      setDrafts(nextDrafts);
      setLocalError('');
      setInput('');
      if (allocationIndex + 1 < targets.length) {
        setAllocationIndex(allocationIndex + 1);
        setStep('cell');
        return;
      }
      setStep('confirm');
    }
  }

  async function onConfirmSubmit(event: FormEvent) {
    event.preventDefault();
    if (!readyToConfirm || busy) {
      return;
    }
    const picks = draftsToConfirmPicks(drafts);
    const fingerprint = confirmPayloadFingerprint(picks);
    const nextCommandId =
      commandId && commandFingerprint === fingerprint ? commandId : createCommandId();
    setCommandId(nextCommandId);
    setCommandFingerprint(fingerprint);
    setConfirmError('');
    const result = await onConfirm(picks, nextCommandId);
    if (!result.ok) {
      setConfirmError(result.message);
      return;
    }
    if (result.outcome === 'shortage') {
      setShortageNotice(result.message);
    }
  }

  return (
    <div className="pick-flow">
      <div className="pick-context">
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
          <button type="button" onClick={() => void onReserve()} disabled={busy}>
            Зарезервировать заказ отбора
          </button>
        ) : null}
        {identifying && currentTarget ? (
          <>
            <p className="pick-progress">
              Строка {allocationIndex + 1} из {targets.length}. Шаг: {currentStepLabel(step)}.
            </p>
            <ol className="pick-steps">
              {STEPS.map((item) => {
                const currentIndex = STEPS.indexOf(step);
                const itemIndex = STEPS.indexOf(item);
                const className =
                  item === step ? 'is-current' : itemIndex < currentIndex ? 'is-done' : '';
                return (
                  <li key={item} className={className}>
                    {currentStepLabel(item)}
                  </li>
                );
              })}
            </ol>
            <dl className="pick-facts">
              <div>
                <dt>Ожидаемая ячейка</dt>
                <dd>{currentTarget.locationCode}</dd>
              </div>
              <div>
                <dt>SKU</dt>
                <dd>
                  {currentTarget.skuName} / {currentTarget.skuCode}
                </dd>
              </div>
              <div>
                <dt>Требуется</dt>
                <dd>{currentTarget.qty} шт.</dd>
              </div>
              <div>
                <dt>Скан шага</dt>
                <dd>
                  {step === 'cell'
                    ? 'ожидает ячейку'
                    : step === 'sku'
                      ? 'ячейка подтверждена, ожидает SKU'
                      : 'ячейка и SKU подтверждены, ожидает количество'}
                </dd>
              </div>
              <div>
                <dt>Движение по строке</dt>
                <dd>не проведено</dd>
              </div>
            </dl>
          </>
        ) : null}
      </div>

      <div className="pick-action">
        {identifying && currentTarget ? (
          <form onSubmit={onStepSubmit}>
            <label>
              {step === 'cell'
                ? 'Код ячейки'
                : step === 'sku'
                  ? 'Код SKU'
                  : 'Количество'}
              <input
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                inputMode={step === 'qty' ? 'numeric' : 'text'}
                value={input}
                onChange={(event) => setInput(event.target.value)}
              />
            </label>
            <button type="submit" disabled={busy}>
              {step === 'qty' ? 'Подтвердить количество шага' : 'Подтвердить шаг'}
            </button>
            <p className="pick-hint">
              Основной путь — ручной ввод в последовательные поля. Подтверждение шага не проводит
              складское движение. Можно указать целое количество не больше allocation.
            </p>
          </form>
        ) : null}

        {readyToConfirm ? (
          <form onSubmit={(event) => void onConfirmSubmit(event)}>
            <p>
              {hasShortage
                ? 'Фактическое количество меньше allocation. Частичный pick не проводится: перед отправкой нужно явно сообщить о недоборе.'
                : 'Все allocation текущей задачи идентифицированы локально. Складское движение ещё не проведено.'}
            </p>
            <ul>
              {drafts.map((draft) => (
                <li key={`${draft.skuCode}-${draft.locationCode}`}>
                  {draft.locationCode} · {draft.skuCode} · {draft.qty} шт. Движение: не проведено.
                </li>
              ))}
            </ul>
            {hasShortage
              ? shortageLines.map((line) => (
                  <p key={`${line.skuCode}-${line.locationCode}`} className="pick-shortage">
                    {shortageConfirmLabel(line.qty, line.allocationQty)}
                  </p>
                ))
              : null}
            <button type="submit" disabled={busy}>
              {hasShortage
                ? shortageLines.length === 1
                  ? shortageConfirmLabel(shortageLines[0].qty, shortageLines[0].allocationQty)
                  : 'Сообщить о недоборе'
                : 'Подтвердить полный отбор'}
            </button>
          </form>
        ) : null}

        {localError ? <p className="error">{localError}</p> : null}
        {confirmError ? <p className="error">{confirmError}</p> : null}
        {shortageNotice ? <p className="ok">{shortageNotice}</p> : null}

        {pickData.task?.status === 'exception' ? (
          <>
            <p className="error">
              {pickData.task.exceptionMessage ??
                'Задание отбора остановлено сервером. Упаковка и отгрузка недоступны, пока исключение не разрешено.'}
            </p>
            {shortageNotice ? null : (
              <p className="pick-blocked">{SHORTAGE_DETAILS_UNAVAILABLE}</p>
            )}
          </>
        ) : null}

        {pickData.order.status === 'ready_to_pack' ? (
          <p>
            Полный отбор подтверждён сервером. Заказ готов к упаковке в {pickData.packLocation.code}.
            Упаковка не запускается.
          </p>
        ) : null}

        {stopped ? (
          <p className="pick-blocked">Упаковка и отгрузка в этом срезе недоступны.</p>
        ) : null}
      </div>
    </div>
  );
}
