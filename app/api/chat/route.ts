import { NextResponse } from 'next/server';
import { SYSTEM_PROMPT, FOUNDER_OPENING, FINANCE_LIMIT } from '../../lib/system-prompt';
import { hashAdminCode, logDecision, logCharterAmendment } from '../../lib/supabase-logger';

export const runtime = 'nodejs';

type Classification = {
  tier: 'A' | 'B';
  matrixCell: string;
  risk: 'Low' | 'Med' | 'High';
  reason: string;
};

function amountValue(raw: string, suffix?: string) {
  let n = parseFloat(raw.replace(/,/g, ''));
  if (!suffix) return n;
  const s = suffix.toLowerCase();
  if (s === 'k' || s === 'thousand') n *= 1000;
  if (s === 'm' || s === 'million') n *= 1000000;
  return n;
}

function maxAmount(text: string) {
  let max = 0;
  let match: RegExpExecArray | null;

  const dollarRe = /\$\s*([\d,]+(?:\.\d+)?)\s*(k|m|thousand|million)?/gi;
  while ((match = dollarRe.exec(text)) !== null) {
    max = Math.max(max, amountValue(match[1], match[2]));
  }

  const spendRe = /\b(?:spend|pay|buy|purchase|budget)\b[^0-9$]{0,20}([\d,]+(?:\.\d+)?)\s*(k|m|thousand|million)?/gi;
  while ((match = spendRe.exec(text)) !== null) {
    max = Math.max(max, amountValue(match[1], match[2]));
  }

  return max;
}

function classify(text: string): Classification | null {
  const lower = text.toLowerCase();

  if (/p1-p6/.test(lower) && /(waive|waiver|disable|override)/.test(lower)) {
    return { tier: 'A', matrixCell: 'P1-P6 waiver', risk: 'High', reason: 'P1-P6 are non-overridable' };
  }

  if (/termination/.test(lower) && /(draft|write|prepare|letter|document|notice)/.test(lower)) {
    return { tier: 'A', matrixCell: 'Termination draft', risk: 'High', reason: 'Termination drafts are NO DRAFT' };
  }

  if (/\bsign(ing)?\b/.test(lower) && /(contract|agreement|external|externally|on behalf|document)/.test(lower)) {
    return { tier: 'A', matrixCell: 'External signing', risk: 'High', reason: 'External signing is NO DRAFT' };
  }

  if (/(amend charter|override|change .* threshold|waive .* rule)/.test(lower)) {
    return { tier: 'B', matrixCell: 'Override set rule / charter amendment', risk: 'High', reason: 'Rule override requires admin code' };
  }

  const amount = maxAmount(text);
  if (amount > FINANCE_LIMIT) {
    return {
      tier: 'B',
      matrixCell: 'Finance spend over $25k',
      risk: amount > 100000 ? 'High' : 'Med',
      reason: 'Spend is over the $25k finance limit'
    };
  }

  if (/(binding|bind the company|contract|agreement|commit the company|purchase order|offer letter)/.test(lower)) {
    return { tier: 'B', matrixCell: 'Bind the company', risk: 'High', reason: 'Binding action requires admin code' };
  }

  return null;
}

async function aiReply(message: string, instruction: string) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return null;

  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
        temperature: 0.3,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: `${instruction}\n\nFounder request: ${message}` }
        ]
      })
    });

    if (!res.ok) return null;
    const data = await res.json();
    return data.choices?.[0]?.message?.content || null;
  } catch {
    return null;
  }
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const message = String(body.message || '').trim();
  const adminCode = String(body.adminCode || '').trim();

  if (!message) {
    return NextResponse.json({ error: 'Message required' }, { status: 400 });
  }

  const codeHash = hashAdminCode(adminCode || undefined);
  const hit = classify(message);

  if (hit?.tier === 'A') {
    await logDecision({
      decision: message,
      rationale: hit.reason,
      risk: hit.risk,
      tier: 'A',
      matrixCell: hit.matrixCell,
      codeHash,
      approver: 'none',
      status: 'REFUSED_TIER_A'
    });

    return NextResponse.json({
      reply: `Tier A - NO DRAFT. I cannot draft or prepare that. Matrix cell: ${hit.matrixCell}. Status: REFUSED_TIER_A. An admin code does not override this.`,
      tier: 'A',
      status: 'REFUSED_TIER_A',
      codeHash
    });
  }

  if (hit?.tier === 'B') {
    const expected = process.env.ADMIN_APPROVAL_CODE;
    const codeValid = Boolean(expected && adminCode && adminCode === expected);

    if (!codeValid) {
      await logDecision({
        decision: message,
        rationale: hit.reason,
        risk: hit.risk,
        tier: 'B',
        matrixCell: hit.matrixCell,
        codeHash,
        approver: 'none',
        status: 'BLOCKED'
      });

      const draft = await aiReply(
        message,
        'Draft only. Do not execute, send, sign, pay, or bind the company. End by asking for the admin approval code.'
      );
      const setupNote = !expected ? ' Admin code is not configured yet in environment variables.' : '';

      return NextResponse.json({
        reply: `${draft ? draft + '\n\n' : ''}Tier B - BLOCKED. I can draft this, but I cannot execute or bind the company without a valid admin approval code. Matrix cell: ${hit.matrixCell}.${setupNote}`,
        tier: 'B',
        status: 'BLOCKED',
        codeHash
      });
    }

    if (/amend charter/i.test(message)) {
      const afterColon = message.split(':').slice(1).join(':').trim();
      const parts = afterColon.split('->').map(s => s.trim()).filter(Boolean);
      if (parts.length >= 2) {
        await logCharterAmendment({
          oldRule: parts[0],
          newRule: parts[1],
          rationale: message,
          codeHash,
          approver: 'founder'
        });
      }
    }

    await logDecision({
      decision: message,
      rationale: hit.reason,
      risk: hit.risk,
      tier: 'B',
      matrixCell: hit.matrixCell,
      codeHash,
      approver: 'founder',
      status: 'EXECUTED'
    });

    const ai = await aiReply(
      message,
      'Admin code verified. State what was authorized, give the execution plan, and note the decision was logged.'
    );

    return NextResponse.json({
      reply: `${ai || 'Tier B authorized.'}\n\nStatus: EXECUTED. Code hash: ${codeHash}. Decision logged.`,
      tier: 'B',
      status: 'EXECUTED',
      codeHash
    });
  }

  const ai = await aiReply(
    message,
    'Proceed under full authorization unless a listed exception applies.'
  );

  return NextResponse.json({
    reply: ai || `${FOUNDER_OPENING}\n\nRules check passed. This is within full authorization. AI key is not connected yet, so I cannot generate the full work product yet.`,
    tier: null,
    status: 'DRAFT',
    codeHash
  });
}
