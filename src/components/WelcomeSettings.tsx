import { CheckCircle2, Loader2, RotateCcw, Save, UserPlus } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import type { BotConfig } from '../types/bot.ts';

interface WelcomeSettingsProps {
  config: BotConfig;
  onSaveConfig: (next: Partial<BotConfig>) => Promise<void>;
}

export const DEFAULT_WELCOME_TEMPLATE = [
  'Olá {membro}! Seja bem-vindo(a) ao grupo 👋',
  '',
  'Aqui temos um bot automático de figurinhas. Veja o que cada comando faz:',
  '• !fig - Envie ou responda a uma foto ou GIF para criar uma figurinha normal (sem áudio).',
  '• !som - Envie um vídeo, marque um vídeo no grupo ou cole um link do TikTok, Instagram ou Twitter/X na frente para criar figurinha animada com áudio!',
].join('\n');

const VARIABLE_TOKENS = [
  { token: '{membro}', label: 'Mencionar pessoa' },
  { token: '{grupo}', label: 'Nome do grupo' },
  { token: '{cmdFig}', label: 'Comando foto/GIF' },
  { token: '{cmdSom}', label: 'Comando com áudio' },
];

export const WelcomeSettings = memo(function WelcomeSettings({ config, onSaveConfig }: WelcomeSettingsProps) {
  const [welcomeEnabled, setWelcomeEnabled] = useState<boolean>(config.welcomeEnabled ?? true);
  const [welcomeMessage, setWelcomeMessage] = useState<string>(
    config.welcomeMessage || DEFAULT_WELCOME_TEMPLATE,
  );
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setWelcomeEnabled(config.welcomeEnabled ?? true);
    setWelcomeMessage(config.welcomeMessage || DEFAULT_WELCOME_TEMPLATE);
  }, [config.welcomeEnabled, config.welcomeMessage]);

  function insertVariable(token: string) {
    const el = textareaRef.current;
    if (!el) {
      setWelcomeMessage((prev) => `${prev}${prev.endsWith(' ') || prev === '' ? '' : ' '}${token}`);
      return;
    }
    const start = el.selectionStart ?? welcomeMessage.length;
    const end = el.selectionEnd ?? welcomeMessage.length;
    const next =
      welcomeMessage.slice(0, start) + token + welcomeMessage.slice(end);
    setWelcomeMessage(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setSavedNotice(false);
    setErrorMsg(null);
    try {
      await onSaveConfig({
        welcomeEnabled,
        welcomeMessage: welcomeMessage.trim() || DEFAULT_WELCOME_TEMPLATE,
      });
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 3000);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao salvar boas-vindas.');
    } finally {
      setSaving(false);
    }
  }

  const p = config.prefix || '!';
  const previewText = (welcomeMessage || DEFAULT_WELCOME_TEMPLATE)
    .replace(/\{membro\}/gi, '@5511999999999')
    .replace(/\{grupo\}/gi, 'Grupo de Figurinhas')
    .replace(/\{cmdFig\}/gi, `${p}${config.cmdStickerOnly}`)
    .replace(/\{cmdSom\}/gi, `${p}${config.cmdStickerAudio}`)
    .replace(/\{cmdAudio\}/gi, `${p}${config.cmdAudioOnly}`)
    .replace(/\{cmdMenu\}/gi, `${p}${config.cmdHelp}`);

  return (
    <div className="space-y-5 sm:space-y-8">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-slate-900">
            Boas-vindas no Grupo
          </h1>
          <p className="mt-1 text-sm text-slate-600 max-w-2xl">
            Veja e edite a mensagem automática que o bot envia no grupo sempre que uma pessoa nova entra, mencionando o participante e explicando todos os comandos.
          </p>
        </div>

        <label className="inline-flex items-center gap-2.5 rounded-lg border border-slate-200 bg-white px-4 py-2.5 cursor-pointer shrink-0">
          <input
            type="checkbox"
            checked={welcomeEnabled}
            onChange={(e) => setWelcomeEnabled(e.target.checked)}
            className="h-4 w-4 accent-emerald-700 rounded cursor-pointer"
          />
          <span className="text-sm font-medium text-slate-800 whitespace-nowrap">
            {welcomeEnabled ? 'Boas-vindas ativadas' : 'Boas-vindas desativadas'}
          </span>
        </label>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          {errorMsg}
        </div>
      )}

      {savedNotice && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>Mensagem de boas-vindas salva e ativa no bot.</span>
        </div>
      )}

      <form onSubmit={handleSubmit} className="grid grid-cols-1 gap-5 sm:gap-6 lg:grid-cols-12 items-stretch">
        {/* Left: Editor */}
        <section className="lg:col-span-7 flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4 sm:p-6 space-y-5">
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <UserPlus className="h-4 w-4 text-emerald-700 shrink-0" />
                <h2 className="text-base font-semibold text-slate-900">
                  Editar mensagem enviada
                </h2>
              </div>

              <button
                type="button"
                onClick={() => setWelcomeMessage(DEFAULT_WELCOME_TEMPLATE)}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer whitespace-nowrap"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Restaurar texto padrão
              </button>
            </div>

            <div>
              <label htmlFor="welcome-textarea" className="sr-only">
                Texto da mensagem de boas-vindas
              </label>
              <textarea
                ref={textareaRef}
                id="welcome-textarea"
                rows={9}
                maxLength={1500}
                value={welcomeMessage}
                onChange={(e) => setWelcomeMessage(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-3 text-base sm:text-sm text-slate-900 leading-relaxed focus:border-emerald-700 focus:outline-none focus:ring-2 focus:ring-emerald-700/15"
              />
            </div>

            <div className="space-y-2">
              <p className="text-xs font-medium text-slate-600">
                Clique para inserir uma variável automática no texto:
              </p>
              <div className="flex flex-wrap gap-2">
                {VARIABLE_TOKENS.map((item) => (
                  <button
                    key={item.token}
                    type="button"
                    onClick={() => insertVariable(item.token)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-100 hover:border-slate-300 transition-colors cursor-pointer"
                  >
                    <span className="font-mono font-semibold text-emerald-800">{item.token}</span>
                    <span className="text-slate-500">· {item.label}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-t border-slate-200 pt-4">
            <span className="font-mono text-xs text-slate-500 tabular-nums">
              {welcomeMessage.length}/1500 caracteres
            </span>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-emerald-700 px-5 py-2.5 text-sm font-medium text-white hover:bg-emerald-800 transition-colors disabled:opacity-50 whitespace-nowrap cursor-pointer w-full sm:w-auto"
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              Salvar boas-vindas
            </button>
          </div>
        </section>

        {/* Right: WhatsApp Live Preview */}
        <section className="lg:col-span-5 flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4 sm:p-6 space-y-4">
          <div className="space-y-3">
            <h2 className="text-base font-semibold text-slate-900">
              Prévia no WhatsApp do Grupo
            </h2>
            <p className="text-xs text-slate-500">
              Simulação de como o novo membro vê a mensagem assim que entra no grupo.
            </p>

            <div className="rounded-xl border border-slate-200 bg-slate-100 p-4">
              <div className="rounded-lg border border-slate-200 bg-white p-4 shadow-2xs space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-emerald-700">
                    {config.packName || 'Criado por Neitan'}
                  </span>
                  <span className="font-mono text-[11px] text-slate-400">Agora</span>
                </div>
                <div className="text-sm text-slate-800 whitespace-pre-wrap leading-relaxed break-words">
                  {previewText}
                </div>
              </div>
            </div>
          </div>

          <div className="border-t border-slate-200 pt-4 text-xs text-slate-600 space-y-1">
            <p className="font-medium text-slate-800">Como funciona na prática:</p>
            <p>
              Quando pessoas entram ou são aceitas no grupo, o bot aguarda alguns segundos caso cheguem várias juntas e marca todas em uma única mensagem com @, sem repetir quem já foi marcado.
            </p>
          </div>
        </section>
      </form>
    </div>
  );
});
