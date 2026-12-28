export type PickStepKind = 'cell' | 'sku' | 'qty' | 'confirm';

export type PickAllocationTarget = {
  skuCode: string;
  skuName: string;
  locationCode: string;
  qty: number;
};

export type PickDraft = {
  skuCode: string;
  locationCode: string;
  qty: number;
};

export type PickOrderLine = {
  sku: { code: string; name: string };
  requestedQty: number;
  reservedQty: number;
  allocations: Array<{ locationCode: string; qty: number }>;
};

export type ShortageLine = {
  skuCode: string;
  locationCode: string;
  qty: number;
  allocationQty: number;
};

export type PickConfirmServerResult = {
  status: string;
  moved?: unknown;
  exceptionCode?: string | null;
  exceptionMessage?: string | null;
};

export type PickConfirmInterpretation =
  | { kind: 'full' }
  | { kind: 'shortage'; message: string }
  | { kind: 'stopped'; message: string };

export const SHORTAGE_DETAILS_UNAVAILABLE =
  'Детали недобора и история строк недоступны после обновления.';

export function flattenPickAllocations(lines: PickOrderLine[]): PickAllocationTarget[] {
  return lines.flatMap((line) =>
    line.allocations.map((allocation) => ({
      skuCode: line.sku.code,
      skuName: line.sku.name,
      locationCode: allocation.locationCode,
      qty: allocation.qty,
    })),
  );
}

export function allocationSignature(targets: PickAllocationTarget[]): string {
  return targets
    .map((target) => `${target.skuCode}:${target.locationCode}:${target.qty}`)
    .join('|');
}

export function normalizeScanValue(value: string): string {
  return value.trim();
}

export function parsePositiveQty(value: string): number | null {
  const trimmed = value.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    return null;
  }
  return Number(trimmed);
}

export function currentStepLabel(step: PickStepKind): string {
  if (step === 'cell') {
    return 'Ячейка';
  }
  if (step === 'sku') {
    return 'SKU';
  }
  if (step === 'qty') {
    return 'Количество';
  }
  return 'Подтверждение';
}

export function validateCellStep(
  entered: string,
  target: PickAllocationTarget,
): string | null {
  const value = normalizeScanValue(entered);
  if (!value) {
    return 'Введите код ячейки. Задача и текущий шаг сохранены.';
  }
  if (value !== target.locationCode) {
    return `Ячейка не совпадает. Считан код ${value}. Ожидалась ${target.locationCode}. Задача и текущий шаг сохранены.`;
  }
  return null;
}

export function validateSkuStep(
  entered: string,
  target: PickAllocationTarget,
): string | null {
  const value = normalizeScanValue(entered);
  if (!value) {
    return 'Введите код SKU. Задача и текущий шаг сохранены.';
  }
  if (value !== target.skuCode) {
    return `SKU не совпадает. Считан код ${value}. Ожидался ${target.skuCode}. Задача и текущий шаг сохранены.`;
  }
  return null;
}

export function validateQtyStep(
  entered: string,
  target: PickAllocationTarget,
): string | null {
  const qty = parsePositiveQty(entered);
  if (qty === null) {
    return 'Количество должно быть целым числом больше нуля. Задача и текущий шаг сохранены.';
  }
  if (qty > target.qty) {
    return `Количество превышает allocation ячейки ${target.locationCode}. Over-pick отклонён, учёт не изменён.`;
  }
  return null;
}

export function draftsToConfirmPicks(drafts: PickDraft[]): PickDraft[] {
  return drafts.map((draft) => ({
    skuCode: draft.skuCode,
    locationCode: draft.locationCode,
    qty: draft.qty,
  }));
}

export function confirmPayloadFingerprint(picks: PickDraft[]): string {
  return JSON.stringify(
    [...picks]
      .map((pick) => ({
        skuCode: pick.skuCode,
        locationCode: pick.locationCode,
        qty: pick.qty,
      }))
      .sort(
        (left, right) =>
          left.skuCode.localeCompare(right.skuCode) ||
          left.locationCode.localeCompare(right.locationCode) ||
          left.qty - right.qty,
      ),
  );
}

export function findShortageLines(
  drafts: PickDraft[],
  targets: PickAllocationTarget[],
): ShortageLine[] {
  return drafts.flatMap((draft) => {
    const target = targets.find(
      (item) => item.skuCode === draft.skuCode && item.locationCode === draft.locationCode,
    );
    if (!target || draft.qty >= target.qty) {
      return [];
    }
    return [
      {
        skuCode: draft.skuCode,
        locationCode: draft.locationCode,
        qty: draft.qty,
        allocationQty: target.qty,
      },
    ];
  });
}

export function shortageConfirmLabel(qty: number, allocationQty: number): string {
  return `Сообщить о недоборе: ${qty} из ${allocationQty}`;
}

export function shortageReportedMessage(
  lines: ShortageLine[],
  exceptionMessage: string | null | undefined,
  moved: boolean,
): string {
  const qtyPart = lines.map((line) => `${line.qty} из ${line.allocationQty}`).join('; ');
  const movement = moved
    ? 'Ранее целые строки проведены сервером. Движение проблемной строки не проведено.'
    : 'движение проблемной строки не проведено';
  const server = exceptionMessage?.trim()
    ? ` ${exceptionMessage.trim()}`
    : ' Задание в исключении.';
  return `Недобор сообщён: ${qtyPart}; ${movement}; резерв активен; задание в исключении.${server}`;
}

export function interpretPickConfirmResponse(
  result: PickConfirmServerResult,
  shortageLines: ShortageLine[],
): PickConfirmInterpretation {
  if (result.moved === true && result.status === 'ready_to_pack' && shortageLines.length === 0) {
    return { kind: 'full' };
  }

  const shortageConfirmed =
    shortageLines.length > 0 &&
    result.status === 'exception' &&
    result.exceptionCode === 'pick_shortage' &&
    typeof result.moved === 'boolean';

  if (shortageConfirmed) {
    return {
      kind: 'shortage',
      message: shortageReportedMessage(
        shortageLines,
        result.exceptionMessage,
        result.moved as boolean,
      ),
    };
  }

  if (result.status === 'exception') {
    return {
      kind: 'stopped',
      message:
        result.exceptionMessage ??
        'Сервер остановил отбор. Движение проблемной строки не показано как выполненное.',
    };
  }

  return {
    kind: 'stopped',
    message:
      result.exceptionMessage ??
      'Ответ сервера не подтвердил полный отбор или исключение по недобору. Успех не объявлен.',
  };
}
