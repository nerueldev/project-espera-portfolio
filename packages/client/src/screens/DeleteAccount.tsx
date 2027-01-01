import React, { useEffect, useId, useRef, useState } from 'react';
import { Sheet } from '../app/ui.js';
import { api } from '../services/api.js';
import { drafts } from '../services/drafts.js';
import { clearAccountPreferences } from '../services/preferences.js';
import { describeError, useLanguage } from '../i18n.js';

/** Asks for a typed word first, so that one stray press or Enter can never delete the account. */
export function DeleteAccountSheet({ onClose, onDeleted }: { onClose: () => void; onDeleted: () => void }) {
  const { t } = useLanguage();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const input = useRef<HTMLInputElement>(null);
  const word = t('account.deleteWord');
  const ready = typed.trim() === word;

  // Disabling the field while deleting drops its focus, so a failure hands it back for the retry.
  useEffect(() => { if (error) input.current?.focus(); }, [error]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteAccount();
      drafts.clear();
      clearAccountPreferences();
      onDeleted();
    } catch (e) {
      // A dropped connection leaves the result unknown, so don't claim the account is still there.
      setError(e instanceof TypeError ? t('account.deleteUnknown') : describeError(t, e, t('account.deleteFailed')));
      setBusy(false);
    }
  }

  return (
    <Sheet title={t('account.deleteTitle')} onClose={() => { if (!busy) onClose(); }} footer={
      <div className="flex justify-end gap-2">
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
        <button type="submit" form={formId} className="btn btn-danger" disabled={!ready || busy}>
          {busy ? t('account.deleting') : t('account.delete')}
        </button>
      </div>
    }>
      <form id={formId} onSubmit={(event) => void submit(event)} className="space-y-4 text-[14px] leading-6">
        <p>{t('account.deleteIntro')}</p>
        <section>
          <h3 className="font-semibold">{t('account.deleteErased')}</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-fg-2">
            <li>{t('account.deleteErasedChats')}</li>
            <li>{t('account.deleteErasedMemory')}</li>
            <li>{t('account.deleteErasedAccount')}</li>
          </ul>
        </section>
        <section>
          <h3 className="font-semibold">{t('account.deleteKept')}</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-fg-2">
            <li>{t('account.deleteKeptServer')}</li>
            <li>{t('account.deleteKeptGithub')}</li>
          </ul>
        </section>
        <label className="block">
          <span className="label mb-1.5">{t('account.deleteType')}</span>
          <input ref={input} className="input" value={typed} placeholder={word} disabled={busy}
            autoComplete="off" autoCapitalize="off" spellCheck={false} onChange={(event) => setTyped(event.target.value)} />
        </label>
        {error && <p role="alert" className="text-danger">{error}</p>}
      </form>
    </Sheet>
  );
}
