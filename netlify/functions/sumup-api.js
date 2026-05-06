// Backendowy proxy do SumUp API.
//
// Akcje:
//   "me"           → GET /v0.1/me  – weryfikacja klucza + merchant_code
//   "transactions" → GET /v2.1/merchants/{merchant_code}/transactions/history
//                    z paginacją po polu links.next, filtry oldest_time/newest_time.
//                    Każda transakcja jest następnie wzbogacana wywołaniem
//                    GET /v2.1/merchants/{merchant_code}/transactions?id={id}
//                    aby uzyskać prowizję (fee_amount) oraz numer wypłaty
//                    (payout_ref) widoczny na wyciągu bankowym.
//
//                    Filtr dat z frontu odnosi się do DATY WYPŁATY na konto
//                    (payout_date), a nie do daty samej transakcji kartowej.
//                    SumUp pozwala filtrować w zapytaniu tylko po czasie
//                    transakcji, więc po stronie funkcji rozszerzamy okno
//                    wstecz (PAYOUT_LOOKBACK_DAYS), pobieramy więcej transakcji,
//                    a następnie po wzbogaceniu o payout_date filtrujemy
//                    do tych, których wypłata trafiła na konto w wybranym
//                    przedziale [startDate, endDate]. Transakcje bez wypłaty
//                    (pending) nie pasują do żadnego miesiąca i są pomijane.
//
//                    Dodatkowo odfiltrowywane są transakcje rozliczane przez
//                    SumUp wewnętrznie (kompensacje), które nie pojawiają się
//                    jako przelew bankowy na wyciągu. Rozpoznajemy je po
//                    BRAKU OPÓŹNIENIA ROZLICZENIOWEGO: prawdziwa wypłata na
//                    konto bankowe ma `payout_date` co najmniej jeden dzień
//                    po dacie transakcji (typowo 1–3 dni roboczych z powodu
//                    cyklu rozliczenia banku). Kompensacje SumUp rozliczane
//                    wewnętrznie mają `payout_date` równy dacie transakcji
//                    (rozliczenie tego samego dnia, bez przelewu bankowego).
//                    Wcześniejsze próby filtrowania po samym kształcie pola
//                    `payout_ref` były nieskuteczne, ponieważ na tym koncie
//                    referencja prawdziwych wypłat również jest czysto
//                    numeryczna (np. "1385171"), więc nie da się ich odróżnić
//                    od kompensacji (np. "8925202580") tylko po cyfrach.
//
// Klucz API jest przekazywany w body żądania od frontu (analogicznie do stripe-api.js)
// i nigdy nie pojawia się po stronie klienta przeglądarki w nagłówkach do SumUp.

const PAYOUT_LOOKBACK_DAYS = 35;

exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
  };

  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers, body: 'Method Not Allowed' };

  try {
    const { apiKey, action, merchantCode, startDate, endDate } = JSON.parse(event.body || '{}');
    if (!apiKey) return { statusCode: 400, headers, body: JSON.stringify({ error: 'Brak klucza API SumUp' }) };

    const sumupHeaders = {
      'Authorization': `Bearer ${apiKey}`,
      'Accept': 'application/json'
    };

    if (!action || action === 'me') {
      const response = await fetch('https://api.sumup.com/v0.1/me', { headers: sumupHeaders });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message = (data && (data.error_message || data.message || data.error)) || `SumUp API zwróciło status ${response.status}`;
        return { statusCode: response.status, headers, body: JSON.stringify({ error: message }) };
      }
      return { statusCode: 200, headers, body: JSON.stringify(data) };
    }

    if (action === 'transactions') {
      let code = merchantCode;
      if (!code) {
        const meRes = await fetch('https://api.sumup.com/v0.1/me', { headers: sumupHeaders });
        const meData = await meRes.json().catch(() => ({}));
        if (!meRes.ok) {
          const message = meData?.error_message || meData?.message || meData?.error || `SumUp /me zwróciło status ${meRes.status}`;
          return { statusCode: meRes.status, headers, body: JSON.stringify({ error: message }) };
        }
        code = meData?.merchant_profile?.merchant_code;
        if (!code) {
          return { statusCode: 500, headers, body: JSON.stringify({ error: 'Nie udało się ustalić merchant_code z konta SumUp.' }) };
        }
      }

      if (!startDate || !endDate) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'Brak zakresu dat (startDate / endDate).' }) };
      }

      // Cofamy `oldest_time` o stały bufor, bo filtr dat z frontu dotyczy daty
      // wypłaty na konto, a SumUp na tym endpoincie pozwala filtrować tylko po
      // czasie transakcji. Bufor obejmuje typowe opóźnienia rozliczeniowe
      // (weekendy, święta, okresy zatrzymania środków u nowych merchantów).
      const lookbackStart = shiftYmd(startDate, -PAYOUT_LOOKBACK_DAYS);
      const oldest = `${lookbackStart}T00:00:00.000Z`;
      const newest = `${endDate}T23:59:59.999Z`;

      const base = `https://api.sumup.com/v2.1/merchants/${encodeURIComponent(code)}/transactions/history`;
      const params = new URLSearchParams({
        oldest_time: oldest,
        newest_time: newest,
        limit: '100',
        order: 'descending'
      });

      let url = `${base}?${params.toString()}`;
      const all = [];
      let safety = 100;

      while (url && safety-- > 0) {
        const r = await fetch(url, { headers: sumupHeaders });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          const message = data?.error_message || data?.message || data?.error || `SumUp transactions/history zwróciło status ${r.status}`;
          return { statusCode: r.status, headers, body: JSON.stringify({ error: message }) };
        }
        if (Array.isArray(data.items)) all.push(...data.items);

        const next = Array.isArray(data.links) ? data.links.find(l => l && l.rel === 'next') : null;
        if (next && next.href) {
          url = next.href.startsWith('http') ? next.href : `https://api.sumup.com${next.href}`;
        } else {
          url = null;
        }
      }

      const enriched = await enrichWithDetails(all, code, sumupHeaders);

      // Po wzbogaceniu mamy `payout_date` na każdej transakcji – teraz
      // przefiltrowanie po dacie wypłaty zwraca tylko te transakcje, których
      // wypłata trafiła na konto w wybranym przedziale (np. transakcja z
      // 28 lutego z payout_date 2 marca pojawi się w raporcie marcowym).
      // Transakcje bez payout_date (jeszcze nierozliczone) nie pasują do
      // żadnego miesiąca i są pomijane.
      const filtered = enriched.filter(t => {
        if (!t || !t.payout_date) return false;
        const pd = String(t.payout_date).slice(0, 10);
        if (pd < startDate || pd > endDate) return false;
        // Kompensacje SumUp rozpoznajemy po braku opóźnienia rozliczeniowego:
        // prawdziwy przelew bankowy ma `payout_date` co najmniej jeden dzień
        // po dacie transakcji (cykl banku). Kompensacje rozliczane wewnętrznie
        // mają `payout_date` w tym samym dniu co transakcja – nie ma żadnego
        // przelewu na konto, więc nie powinny być wykazywane na raporcie.
        const txTs = t.timestamp ? String(t.timestamp).slice(0, 10) : null;
        if (txTs && pd === txTs) return false;
        return true;
      });

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ merchantCode: code, transactions: filtered })
      };
    }

    return { statusCode: 400, headers, body: JSON.stringify({ error: `Nieznana akcja: ${action}` }) };
  } catch (error) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: error.message }) };
  }
};

// Wzbogaca listę transakcji o prowizję i referencję wypłaty.
// Pobiera szczegóły każdej transakcji równolegle z ograniczoną liczbą połączeń,
// aby nie przekroczyć limitów API SumUp.
async function enrichWithDetails(transactions, merchantCode, sumupHeaders) {
  const concurrency = 6;
  const out = new Array(transactions.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= transactions.length) return;
      const t = transactions[i];
      const id = t && (t.id || t.transaction_id);
      if (!id) { out[i] = t; continue; }
      try {
        const url = `https://api.sumup.com/v2.1/merchants/${encodeURIComponent(merchantCode)}/transactions?id=${encodeURIComponent(id)}`;
        const r = await fetch(url, { headers: sumupHeaders });
        if (!r.ok) { out[i] = t; continue; }
        const detail = await r.json().catch(() => null);
        out[i] = detail ? mergeDetail(t, detail) : t;
      } catch {
        out[i] = t;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, transactions.length) }, worker));
  return out;
}

function shiftYmd(ymd, deltaDays) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function mergeDetail(t, detail) {
  const events = Array.isArray(detail.events) ? detail.events : [];

  // SumUp zapisuje prowizję pobraną z transakcji najczęściej na evencie PAYOUT
  // (to event opisujący przelew na konto bankowe – jego `fee_amount` to kwota
  // potrącona przy wypłacie). Awaryjnie szukamy `fee_amount` na pozostałych
  // eventach, a jeszcze później na poziomie głównego obiektu detail.
  let feeTotal = 0;
  let hasFee = false;

  const eventTypeOf = (e) => (e.type || e.event_type || '').toUpperCase();
  const numericFee = (v) => {
    const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? parseFloat(v) : NaN);
    return Number.isFinite(n) ? n : null;
  };

  const payoutEvent = events.find(e => eventTypeOf(e) === 'PAYOUT');
  const payoutFee = payoutEvent ? numericFee(payoutEvent.fee_amount) : null;
  if (payoutFee !== null && payoutFee !== 0) {
    feeTotal = payoutFee;
    hasFee = true;
  }

  if (!hasFee) {
    for (const e of events) {
      if (eventTypeOf(e) === 'PAYOUT') continue;
      const fee = numericFee(e.fee_amount);
      if (fee !== null && fee !== 0) {
        feeTotal += fee;
        hasFee = true;
      }
    }
  }

  if (!hasFee) {
    const topFee = numericFee(detail.fee_amount);
    if (topFee !== null && topFee !== 0) {
      feeTotal = topFee;
      hasFee = true;
    }
  }

  // Numer wypłaty na wyciągu bankowym (np. "1385171" lub "PID808331").
  // SumUp zwraca go najczęściej jako `payout_ref` na evencie PAYOUT;
  // jeśli to pole jest puste, używamy `payout_id` lub `id` eventu jako
  // wartości zastępczej do wyświetlenia w UI/PDF.
  const explicitRef = payoutEvent && payoutEvent.payout_ref
    ? String(payoutEvent.payout_ref).trim()
    : null;
  const fallbackRef = payoutEvent
    ? (payoutEvent.payout_id || payoutEvent.id || null)
    : null;
  const displayRef = explicitRef || fallbackRef || null;
  const payoutDate = payoutEvent && payoutEvent.timestamp
    ? String(payoutEvent.timestamp).slice(0, 10)
    : (t.payout_date || null);

  // Faktyczna kwota przelana na rachunek bankowy w ramach tej transakcji.
  // Pole `amount` na evencie PAYOUT to wartość, która naprawdę pojawia się
  // na wyciągu bankowym dla tej transakcji – po potrąceniu prowizji
  // (`fee_amount`) oraz po potrąceniu kwot przekierowanych na pokrycie
  // refundów innych transakcji w tym samym cyklu (`deducted_amount`,
  // `deducted_fee_amount`). Dla zwykłych transakcji bez refundów
  // `payout_amount = amount - fee_amount`. Dla transakcji, z których
  // SumUp pobrał środki na pokrycie refundów (np. transakcja 1,25 PLN
  // z 18.10.2025 → faktyczna wypłata 0,10 PLN przy własnym refundzie
  // 1,00 PLN i potrąceniach 0,13 PLN za refundy innych transakcji
  // oraz prowizji 0,02 PLN) pokazujemy tę realną wartość zamiast
  // surowej kwoty transakcji.
  const payoutAmountRaw = payoutEvent ? numericFee(payoutEvent.amount) : null;
  const payoutAmount = payoutAmountRaw !== null ? Math.round(payoutAmountRaw * 100) / 100 : null;

  // Kompensacje: kwoty potrącone z tej transakcji na pokrycie refundów innych
  // transakcji w tym samym cyklu wypłatowym. SumUp raportuje je na evencie
  // PAYOUT jako `deducted_amount` (suma refundów obcych pokrytych z tej
  // transakcji) oraz `deducted_fee_amount` (prowizja od tych refundów).
  // W kolumnie "Prowizja i kompensacje" pokazujemy łączną sumę prowizji
  // SumUpa i tych kompensacji.
  let compensationTotal = 0;
  if (payoutEvent) {
    const ded = numericFee(payoutEvent.deducted_amount);
    const dedFee = numericFee(payoutEvent.deducted_fee_amount);
    if (ded !== null) compensationTotal += ded;
    if (dedFee !== null) compensationTotal += dedFee;
  }
  const compensationAmount = compensationTotal !== 0
    ? Math.round(compensationTotal * 100) / 100
    : 0;

  return {
    ...t,
    fee_amount: hasFee ? Math.round(feeTotal * 100) / 100 : null,
    compensation_amount: compensationAmount,
    payout_ref: displayRef,
    payout_date: payoutDate,
    payout_amount: payoutAmount
  };
}
