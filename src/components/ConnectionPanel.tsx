import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  HardDrive,
  Loader2,
  LogOut,
  MessageSquare,
  Moon,
  Phone,
  Power,
  QrCode,
  RefreshCw,
  Save,
  ShieldCheck,
  Smartphone,
  Trash2,
  Unplug,
  Upload,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import type { SavedLocalSession } from '../App.tsx';
import type { BotConfig, BotStateSnapshot } from '../types/bot.ts';

interface ConnectionPanelProps {
  botState: BotStateSnapshot;
  savedSession: SavedLocalSession | null;
  onStartQr: () => Promise<void>;
  onStartPairing: (phoneNumber: string) => Promise<void>;
  onDisconnect: (logout: boolean) => Promise<void>;
  onRestoreSavedSession: (customBundle?: SavedLocalSession) => Promise<void>;
  onReconnect: () => Promise<void>;
  onSaveConfig: (next: Partial<BotConfig>) => Promise<void>;
  onToggleBotPower: () => Promise<void>;
  togglingBotPower: boolean;
  onNavigateWelcome: () => void;
}

export const ConnectionPanel = memo(function ConnectionPanel({
  botState,
  savedSession,
  onStartQr,
  onStartPairing,
  onDisconnect,
  onRestoreSavedSession,
  onReconnect,
  onSaveConfig,
  onToggleBotPower,
  togglingBotPower,
  onNavigateWelcome,
}: ConnectionPanelProps) {
  const [phoneInput, setPhoneInput] = useState('55');
  const [pairingBusy, setPairingBusy] = useState(false);
  const [qrBusy, setQrBusy] = useState(false);
  const [disconnectBusy, setDisconnectBusy] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [reconnectBusy, setReconnectBusy] = useState(false);
  const [reconnectDoneMsg, setReconnectDoneMsg] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const backupInputRef = useRef<HTMLInputElement | null>(null);

  const [packName, setPackName] = useState(botState.config.packName);
  const [authorName, setAuthorName] = useState(botState.config.authorName);
  const [savingMeta, setSavingMeta] = useState(false);
  const [savedMeta, setSavedMeta] = useState(false);
  const [togglingQuick, setTogglingQuick] = useState<'private' | 'audio' | 'autoclear' | null>(null);
  const [clearingChatsNow, setClearingChatsNow] = useState(false);
  const [clearChatsNotice, setClearChatsNotice] = useState<string | null>(null);

  useEffect(() => {
    setPackName(botState.config.packName);
    setAuthorName(botState.config.authorName);
  }, [botState.config.packName, botState.config.authorName]);

  const isConnected = botState.status === 'connected';
  const isConnecting = botState.status === 'connecting';
  const p = botState.config.prefix || '!';

  async function handlePairingSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLocalError(null);
    const digits = phoneInput.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) {
      setLocalError('Digite o número completo com código do país e DDD (ex: 5511999999999).');
      return;
    }
    setPairingBusy(true);
    try {
      await onStartPairing(digits);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Erro ao solicitar código de convite.');
    } finally {
      setPairingBusy(false);
    }
  }

  async function handleQrClick() {
    setLocalError(null);
    setQrBusy(true);
    try {
      await onStartQr();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Erro ao gerar QR Code.');
    } finally {
      setQrBusy(false);
    }
  }

  async function handleDisconnect(logout: boolean) {
    setLocalError(null);
    setDisconnectBusy(true);
    try {
      await onDisconnect(logout);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Erro ao encerrar sessão.');
    } finally {
      setDisconnectBusy(false);
    }
  }

  async function handleSaveMeta(e: React.FormEvent) {
    e.preventDefault();
    setSavingMeta(true);
    setSavedMeta(false);
    setLocalError(null);
    try {
      await onSaveConfig({
        packName: packName.trim() || 'Criado por Neitan',
        authorName: authorName.trim() || 'natansoarex',
      });
      setSavedMeta(true);
      setTimeout(() => setSavedMeta(false), 2500);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Erro ao salvar pacote e autor.');
    } finally {
      setSavingMeta(false);
    }
  }

  async function copyTextSafe(value: string): Promise<boolean> {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch {
      // Fall back to textarea selection copy inside restricted iframes
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = value;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }

  async function handleCopyCode() {
    if (!botState.pairingCode) return;
    const copied = await copyTextSafe(botState.pairingCode);
    if (copied) {
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2000);
    }
  }

  async function handleRestoreClick() {
    setLocalError(null);
    setRestoreBusy(true);
    try {
      await onRestoreSavedSession();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Não foi possível restaurar a sessão.');
    } finally {
      setRestoreBusy(false);
    }
  }

  async function handleReconnectClick() {
    setLocalError(null);
    setReconnectDoneMsg(false);
    setReconnectBusy(true);
    try {
      await onReconnect();
      setReconnectDoneMsg(true);
      setTimeout(() => setReconnectDoneMsg(false), 3000);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Não foi possível reconectar a sessão.');
    } finally {
      setReconnectBusy(false);
    }
  }

  function handleDownloadBackup() {
    if (!savedSession) return;
    const blob = new Blob([JSON.stringify(savedSession, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `neitan_studio_sessao_${(savedSession.phone || 'bot').replace(/\D/g, '') || 'whatsapp'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleImportBackup(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setLocalError(null);
    setRestoreBusy(true);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as SavedLocalSession;
      await onRestoreSavedSession(parsed);
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Arquivo de backup de sessão inválido.',
      );
    } finally {
      setRestoreBusy(false);
    }
  }

  async function handleTogglePrivate() {
    setLocalError(null);
    setTogglingQuick('private');
    try {
      await onSaveConfig({ respondInPrivate: !botState.config.respondInPrivate });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Erro ao alterar atendimento no privado.');
    } finally {
      setTogglingQuick(null);
    }
  }

  async function handleToggleStrictAudio() {
    setLocalError(null);
    setTogglingQuick('audio');
    try {
      await onSaveConfig({ strictAudioProtection: !botState.config.strictAudioProtection });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Erro ao alterar proteção de áudio.');
    } finally {
      setTogglingQuick(null);
    }
  }

  async function handleToggleAutoClear() {
    setLocalError(null);
    setTogglingQuick('autoclear');
    try {
      await onSaveConfig({ autoClearChatsEnabled: !botState.config.autoClearChatsEnabled });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Erro ao alterar limpeza automática.');
    } finally {
      setTogglingQuick(null);
    }
  }

  async function handleClearChatsNow() {
    setLocalError(null);
    setClearChatsNotice(null);
    setClearingChatsNow(true);
    try {
      const resp = await fetch('/api/whatsapp/clear-chats', { method: 'POST' });
      const data = (await resp.json()) as {
        error?: string;
        deferred?: boolean;
        result?: { clearedChats?: number };
      };
      if (!resp.ok) {
        throw new Error(data.error || 'Não foi possível limpar as conversas agora.');
      }
      if (data.deferred) {
        setClearChatsNotice('Há pedidos na fila — vai limpar assim que terminar.');
      } else {
        const count = data.result?.clearedChats ?? 0;
        setClearChatsNotice(
          count > 0
            ? `${count} conversa(s) e memória limpas.`
            : 'Memória e cache local limpos.',
        );
      }
      setTimeout(() => setClearChatsNotice(null), 4000);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Erro ao limpar conversas.');
    } finally {
      setClearingChatsNow(false);
    }
  }

  const displayError = localError || botState.lastError;
  const isReconnectBanner = Boolean(!localError && botState.lastError && isConnecting);
  const diagnostics = botState.diagnostics ?? [];
  const health = botState.connectionHealth;
  const formatTimeShort = (iso?: string | null) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleTimeString('pt-BR', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  };

  return (
    <div className="space-y-5 sm:space-y-8">
      {/* Header + Live Online/Offline Status Summary */}
      <div className="flex flex-col gap-3 sm:gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-slate-900">
            Conexão do WhatsApp
          </h1>
          <p className="mt-1 text-sm text-slate-600 max-w-xl">
            Gerencie o aparelho conectado, backup da sessão e alertas em tempo real.
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white px-4 py-2.5 flex items-center gap-3 shrink-0">
          {isConnected ? (
            <>
              <Wifi className="h-4 w-4 text-emerald-700 shrink-0" />
              <div className="text-xs">
                <p className="font-semibold text-emerald-700">Status: Online</p>
                <p className="font-mono text-slate-600 tabular-nums">
                  {botState.connectedPhone || 'Sessão ativa'}
                </p>
              </div>
            </>
          ) : (
            <>
              <WifiOff className="h-4 w-4 text-slate-500 shrink-0" />
              <div className="text-xs">
                <p className="font-semibold text-slate-800">
                  {isConnecting ? 'Status: Conectando...' : 'Status: Offline'}
                </p>
                <p className="text-slate-500">
                  {botState.status === 'qr_ready'
                    ? 'QR Code aguardando leitura'
                    : botState.status === 'pairing_ready'
                      ? 'Código de convite ativo'
                      : isConnecting && botState.hasDiskSession
                        ? 'Reconectando sessão salva...'
                        : isConnecting
                          ? 'Abrindo conexão...'
                          : 'Nenhuma sessão vinculada'}
                </p>
              </div>
            </>
          )}
        </div>
      </div>

      {displayError && (
        <div
          role="alert"
          className={`flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between rounded-lg border px-4 py-3 text-sm ${
            isReconnectBanner
              ? 'border-amber-200 bg-amber-50 text-amber-900'
              : 'border-red-200 bg-red-50 text-red-800'
          }`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            <span className="break-words">{displayError}</span>
          </div>
          {!isConnected &&
            (botState.hasDiskSession || savedSession) &&
            !botState.sessionInvalidated && (
              <button
                type="button"
                onClick={handleReconnectClick}
                disabled={reconnectBusy || restoreBusy}
                className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium text-white transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer ${
                  isReconnectBanner
                    ? 'bg-amber-700 hover:bg-amber-800'
                    : 'bg-red-700 hover:bg-red-800'
                }`}
              >
                {reconnectBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                Reconectar agora
              </button>
            )}
        </div>
      )}

      {/* Pack Name & Author quick configuration bar */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
        <form
          onSubmit={handleSaveMeta}
          className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between"
        >
          <div className="grid flex-1 gap-3 sm:gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="conn-pack-name" className="block text-xs font-semibold text-slate-700">
                Nome do Pacote da Figurinha
              </label>
              <input
                id="conn-pack-name"
                type="text"
                maxLength={40}
                value={packName}
                onChange={(e) => setPackName(e.target.value)}
                placeholder="Ex: Criado por Neitan"
                className="mt-1.5 w-full min-h-[44px] sm:min-h-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-base sm:text-sm text-slate-900 focus:border-emerald-700 focus:outline-none"
              />
            </div>
            <div>
              <label htmlFor="conn-author-name" className="block text-xs font-semibold text-slate-700">
                Autor da Figurinha
              </label>
              <input
                id="conn-author-name"
                type="text"
                maxLength={40}
                value={authorName}
                onChange={(e) => setAuthorName(e.target.value)}
                placeholder="Ex: natansoarex"
                className="mt-1.5 w-full min-h-[44px] sm:min-h-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-base sm:text-sm text-slate-900 focus:border-emerald-700 focus:outline-none"
              />
            </div>
          </div>

          <div className="flex flex-col-reverse sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2.5 sm:gap-3 shrink-0">
            {savedMeta && (
              <span className="inline-flex items-center justify-center gap-1 text-xs font-medium text-emerald-700">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Salvo
              </span>
            )}
            <button
              type="button"
              onClick={onNavigateWelcome}
              className="inline-flex min-h-[44px] sm:min-h-0 items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap cursor-pointer"
            >
              Editar boas-vindas ({botState.config.welcomeEnabled ? 'Ativo' : 'Off'})
            </button>
            <button
              type="submit"
              disabled={savingMeta}
              className="inline-flex min-h-[44px] sm:min-h-0 items-center justify-center gap-2 rounded-lg border border-slate-200 bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 transition-colors whitespace-nowrap disabled:opacity-50 cursor-pointer"
            >
              {savingMeta ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              Salvar Pacote e Autor
            </button>
          </div>
        </form>

        <div className="mt-4 border-t border-slate-200 pt-4 grid gap-3 sm:grid-cols-2">
          <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5">
            <div className="flex items-start gap-2.5 min-w-0">
              <MessageSquare className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <p className="text-xs font-semibold text-slate-900">
                  Atendimento no Privado
                </p>
                <p className="text-[11px] text-slate-600">
                  {botState.config.respondInPrivate
                    ? 'Ativado: faz figurinhas em grupos e no chat privado.'
                    : 'Desativado: ignora o privado e atende somente em grupos.'}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleTogglePrivate}
              disabled={togglingQuick === 'private'}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                botState.config.respondInPrivate
                  ? 'border-emerald-700 bg-emerald-700 text-white hover:bg-emerald-800'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
              }`}
            >
              {togglingQuick === 'private'
                ? 'Salvando...'
                : botState.config.respondInPrivate
                  ? 'Privado: Ativo'
                  : 'Privado: Off'}
            </button>
          </div>

          <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5">
            <div className="flex items-start gap-2.5 min-w-0">
              <ShieldCheck className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <p className="text-xs font-semibold text-slate-900">
                  Proteção Extra de Áudio ({p}{botState.config.cmdStickerAudio})
                </p>
                <p className="text-[11px] text-slate-600">
                  {botState.config.strictAudioProtection
                    ? 'Ativa: valida o áudio antes de enviar e bloqueia vídeo mudo.'
                    : 'Desativada: envia a figurinha mesmo se o vídeo não tiver som.'}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleToggleStrictAudio}
              disabled={togglingQuick === 'audio'}
              className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                botState.config.strictAudioProtection
                  ? 'border-emerald-700 bg-emerald-700 text-white hover:bg-emerald-800'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
              }`}
            >
              {togglingQuick === 'audio'
                ? 'Salvando...'
                : botState.config.strictAudioProtection
                  ? 'Proteção: Ativa'
                  : 'Proteção: Off'}
            </button>
          </div>

          <div className="sm:col-span-2 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-2.5">
            <div className="flex items-start gap-2.5 min-w-0">
              <Trash2 className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <p className="text-xs font-semibold text-slate-900">
                  Limpeza Automática de Conversas (a cada 10 min)
                </p>
                <p className="text-[11px] text-slate-600">
                  {botState.autoClearStatus?.pendingAfterQueue
                    ? 'Aguardando pedidos da fila terminarem para limpar todas as conversas e memória.'
                    : botState.config.autoClearChatsEnabled
                      ? 'Limpa grupos e conversas sem sair dos grupos e libera memória local. Se houver pedido na fila, aguarda terminar e tenta a cada 1 min.'
                      : 'Desativada: mantém o histórico de conversas no WhatsApp até você ativar novamente.'}
                </p>
                {clearChatsNotice && (
                  <p className="mt-1 text-[11px] font-medium text-emerald-700">
                    {clearChatsNotice}
                  </p>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {isConnected && (
                <button
                  type="button"
                  onClick={() => void handleClearChatsNow()}
                  disabled={clearingChatsNow}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  {clearingChatsNow ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                  Limpar agora
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleToggleAutoClear()}
                disabled={togglingQuick === 'autoclear'}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                  botState.config.autoClearChatsEnabled
                    ? 'border-emerald-700 bg-emerald-700 text-white hover:bg-emerald-800'
                    : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
                }`}
              >
                {togglingQuick === 'autoclear'
                  ? 'Salvando...'
                  : botState.config.autoClearChatsEnabled
                    ? 'Limpeza: Ativa'
                    : 'Limpeza: Off'}
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Local Session Persistence & Hibernation Recovery Strip */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-start gap-3">
            <HardDrive className="h-5 w-5 text-emerald-700 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <h2 className="text-sm font-semibold text-slate-900">
                Backup da Sessão
              </h2>
              <p className="text-xs text-slate-600">
                {savedSession
                  ? `Sessão salva no navegador (${savedSession.phone || 'Bot'}) para reconectar sem ler QR Code de novo.`
                  : 'As credenciais serão salvas automaticamente assim que conectar.'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <input
              ref={backupInputRef}
              type="file"
              accept="application/json,.json"
              onChange={handleImportBackup}
              className="sr-only"
            />

            {!isConnected && (savedSession || botState.hasDiskSession) && (
              <button
                type="button"
                onClick={botState.hasDiskSession ? handleReconnectClick : handleRestoreClick}
                disabled={restoreBusy || reconnectBusy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3.5 py-2 text-xs font-medium text-white hover:bg-emerald-800 transition-colors whitespace-nowrap disabled:opacity-50 cursor-pointer"
              >
                {restoreBusy || reconnectBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                {botState.hasDiskSession ? 'Reconectar WhatsApp' : 'Restaurar WhatsApp salvo'}
              </button>
            )}

            {savedSession && (
              <button
                type="button"
                onClick={handleDownloadBackup}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
                Baixar backup
              </button>
            )}

            <button
              type="button"
              onClick={() => backupInputRef.current?.click()}
              disabled={restoreBusy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap disabled:opacity-50 cursor-pointer"
            >
              <Upload className="h-3.5 w-3.5" />
              Importar backup
            </button>
          </div>
        </div>
      </section>

      {isConnected ? (
        <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-6">
          <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
            <div className="space-y-1.5">
              {botState.config.botPaused ? (
                <div className="flex items-center gap-2 text-amber-700 text-sm font-medium">
                  <Moon className="h-4 w-4 shrink-0" />
                  <span>Bot em descanso (WhatsApp conectado, sem responder comandos)</span>
                </div>
              ) : (
                <div className="flex items-center gap-2 text-emerald-700 text-sm font-medium">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>WhatsApp online e respondendo comandos</span>
                </div>
              )}
              <h2 className="text-lg sm:text-xl font-semibold text-slate-900">
                {botState.connectedName || 'WhatsApp Bot'}
              </h2>
              <p className="font-mono text-sm text-slate-600 tabular-nums">
                Número vinculado: {botState.connectedPhone || 'Sessão ativa'}
              </p>
              {botState.config.botPaused && (
                <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 max-w-xl">
                  Seu WhatsApp continua conectado normalmente sem precisar ler QR Code de novo. Clique em{' '}
                  <span className="font-semibold">Ligar bot agora</span> quando quiser que ele volte a responder.
                </p>
              )}
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:flex sm:flex-wrap sm:items-center sm:gap-3">
              <button
                type="button"
                onClick={() => void onToggleBotPower()}
                disabled={togglingBotPower}
                className={`inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-semibold transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer ${
                  botState.config.botPaused
                    ? 'bg-emerald-700 text-white hover:bg-emerald-800'
                    : 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                }`}
              >
                {togglingBotPower ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Power className="h-4 w-4" />
                )}
                {botState.config.botPaused ? 'Ligar bot agora' : 'Desligar bot (Descanso)'}
              </button>
              <button
                type="button"
                onClick={handleReconnectClick}
                disabled={reconnectBusy || disconnectBusy}
                title="Reinicia a conexão do WhatsApp agora sem deslogar (útil após erros de rede ou descriptografia)"
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm font-medium text-emerald-900 hover:bg-emerald-100 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
              >
                {reconnectBusy ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="h-4 w-4" />
                )}
                {reconnectDoneMsg ? 'Reconectado!' : 'Reconectar agora'}
              </button>
              <button
                type="button"
                onClick={() => handleDisconnect(false)}
                disabled={disconnectBusy}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
              >
                <Unplug className="h-4 w-4" />
                Desconectar sessão
              </button>
              <button
                type="button"
                onClick={() => handleDisconnect(true)}
                disabled={disconnectBusy}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-red-200 bg-white px-4 py-2.5 text-sm font-medium text-red-700 hover:bg-red-50 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
              >
                <LogOut className="h-4 w-4" />
                Desvincular aparelho
              </button>
            </div>
          </div>

          <div className="mt-5 border-t border-slate-200 pt-4 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-slate-600">
            <span>
              Pacote: <strong className="text-slate-900">{botState.config.packName}</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Autor: <strong className="text-slate-900">{botState.config.authorName}</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Boas-vindas:{' '}
              <strong className="text-slate-900">
                {botState.config.welcomeEnabled ? 'Ativas' : 'Desativadas'}
              </strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Fila:{' '}
              <strong className="font-mono text-slate-900 tabular-nums">
                {botState.queue?.totalCount ?? 0}/{botState.queue?.maxSize ?? 20}
              </strong>
            </span>
          </div>
        </section>
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 items-stretch">
          {/* Option 1: Phone Number Pairing Code */}
          <section className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4 sm:p-6">
            <div>
              <div className="flex items-center justify-between gap-4">
                <div className="flex items-center gap-2.5">
                  <Phone className="h-5 w-5 text-emerald-700 shrink-0" />
                  <h2 className="text-base sm:text-lg font-semibold text-slate-900">
                    Conectar com Número e Código
                  </h2>
                </div>
                <span className="text-xs font-medium text-slate-500 whitespace-nowrap">
                  Sem câmera
                </span>
              </div>

              <p className="mt-2 text-sm text-slate-600">
                Digite o número do WhatsApp separado que vai virar o bot (com DDI + DDD). Você receberá um código de 8 dígitos para digitar no aparelho.
              </p>

              <form onSubmit={handlePairingSubmit} className="mt-5 space-y-4">
                <div>
                  <label
                    htmlFor="bot-phone-input"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Número do WhatsApp do Bot (somente dígitos, com DDI)
                  </label>
                  <div className="mt-1.5 flex flex-col sm:flex-row gap-2.5 sm:gap-2">
                    <input
                      id="bot-phone-input"
                      type="tel"
                      inputMode="numeric"
                      value={phoneInput}
                      onChange={(e) => setPhoneInput(e.target.value)}
                      placeholder="5511999999999"
                      className="w-full min-h-[44px] rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 font-mono text-base sm:text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-700 focus:outline-none focus:ring-2 focus:ring-emerald-700/15 tabular-nums"
                    />
                    <button
                      type="submit"
                      disabled={pairingBusy}
                      className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-emerald-700 px-4 py-2.5 text-sm font-medium text-white hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 cursor-pointer w-full sm:w-auto"
                    >
                      {pairingBusy ? (
                        <>
                          <Loader2 className="h-4 w-4 animate-spin" />
                          Gerando...
                        </>
                      ) : (
                        'Gerar código'
                      )}
                    </button>
                  </div>
                  <p className="mt-1.5 text-xs text-slate-500">
                    Exemplo Brasil: <span className="font-mono">55</span> (país) +{' '}
                    <span className="font-mono">11</span> (DDD) +{' '}
                    <span className="font-mono">999999999</span>.
                  </p>
                </div>
              </form>

              {botState.pairingCode && (
                <div className="mt-5 rounded-lg border border-emerald-200 bg-emerald-50/70 p-4">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs font-medium text-emerald-800 truncate">
                      Código para {botState.pairingPhone}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyCode}
                      className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-emerald-200 bg-white px-2.5 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-50 cursor-pointer shrink-0"
                    >
                      {copiedCode ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedCode ? 'Copiado' : 'Copiar código'}
                    </button>
                  </div>
                  <div className="mt-3 text-center font-mono text-2xl sm:text-3xl font-semibold tracking-[0.16em] sm:tracking-[0.22em] text-slate-900 tabular-nums">
                    {botState.pairingCode}
                  </div>
                </div>
              )}
            </div>

            <div className="mt-6 border-t border-slate-200 pt-4 text-xs text-slate-600 space-y-1">
              <p className="font-medium text-slate-800">Onde inserir o código no WhatsApp:</p>
              <p>1. Abra o WhatsApp do bot → Configurações → Aparelhos conectados.</p>
              <p>2. Toque em Conectar aparelho → Conectar com número de telefone.</p>
              <p>3. Digite os 8 dígitos exibidos acima.</p>
            </div>
          </section>

          {/* Option 2: QR Code */}
          <section className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4 sm:p-6">
            <div>
              <div className="flex items-center justify-between gap-4">
                <div className="flex items-center gap-2.5">
                  <QrCode className="h-5 w-5 text-emerald-700 shrink-0" />
                  <h2 className="text-lg font-semibold text-slate-900">
                    Conectar via QR Code
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={handleQrClick}
                  disabled={qrBusy || isConnecting}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${qrBusy || isConnecting ? 'animate-spin' : ''}`} />
                  {botState.qrDataUrl ? 'Atualizar QR' : 'Gerar QR Code'}
                </button>
              </div>

              <p className="mt-2 text-sm text-slate-600">
                Prefere escanear com a câmera? Gere um QR Code ao vivo e leia usando o WhatsApp do número dedicado ao bot.
              </p>

              <div className="mt-5 flex min-h-[240px] flex-col items-center justify-center rounded-lg border border-slate-200 bg-slate-50 p-6">
                {botState.qrDataUrl ? (
                  <div className="space-y-3 text-center">
                    <img
                      src={botState.qrDataUrl}
                      alt="QR Code para conectar o WhatsApp do bot"
                      className="mx-auto h-52 w-52 rounded-lg border border-slate-200 bg-white p-2"
                    />
                    <p className="text-xs text-slate-500">
                      Aguardando leitura no WhatsApp...
                    </p>
                  </div>
                ) : isConnecting || qrBusy ? (
                  <div className="flex flex-col items-center gap-2.5 text-center max-w-xs">
                    <Loader2 className="h-7 w-7 animate-spin text-emerald-700" />
                    <p className="text-sm font-medium text-slate-700">
                      {botState.hasDiskSession && botState.lastError
                        ? 'Reconectando sessão salva ao WhatsApp...'
                        : 'Estabelecendo sessão segura com o WhatsApp...'}
                    </p>
                    {botState.lastError && (
                      <p className="text-xs text-slate-500 break-words">
                        {botState.lastError}
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-col items-center gap-3 text-center max-w-xs">
                    <Smartphone className="h-8 w-8 text-slate-400" />
                    <p className="text-sm text-slate-600">
                      Clique em Gerar QR Code para iniciar o pareamento pela câmera.
                    </p>
                    <button
                      type="button"
                      onClick={handleQrClick}
                      className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 transition-colors cursor-pointer"
                    >
                      Gerar QR Code agora
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div className="mt-6 border-t border-slate-200 pt-4 text-xs text-slate-600 space-y-1">
              <p className="font-medium text-slate-800">Dica de isolamento:</p>
              <p>
                As credenciais ficam salvas localmente na sessão do bot, permitindo usar um chip ou WhatsApp Business exclusivo separado do seu aparelho pessoal.
              </p>
            </div>
          </section>
        </div>
      )}

      {/* Live Connection Diagnostics & Error Feed */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 space-y-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2.5">
            <Activity className="h-4 w-4 text-emerald-700 shrink-0" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Diagnóstico e Alertas da Conexão
              </h2>
              <p className="text-xs text-slate-500">
                Mostra quedas do WhatsApp, falhas de descriptografia, rejeições e lentidão em tempo real.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-slate-600 tabular-nums">
              <span>Conectou: {formatTimeShort(health?.lastConnectedAt)}</span>
              <span>Último ping: {formatTimeShort(health?.lastPingOkAt)}</span>
              <span>Reconexões: {health?.reconnectAttempts ?? 0}</span>
              {(health?.consecutiveCiphertextErrors ?? 0) > 0 && (
                <span className="text-amber-700 font-semibold">
                  Falhas chave: {health?.consecutiveCiphertextErrors}
                </span>
              )}
            </div>
            {(botState.hasDiskSession || savedSession) && !botState.sessionInvalidated && (
              <button
                type="button"
                onClick={handleReconnectClick}
                disabled={reconnectBusy || restoreBusy || disconnectBusy}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
              >
                {reconnectBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-700" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5 text-emerald-700" />
                )}
                {reconnectDoneMsg ? 'Conexão reiniciada' : 'Reconectar WhatsApp'}
              </button>
            )}
          </div>
        </div>

        {diagnostics.length === 0 ? (
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-3 text-xs text-slate-600">
            Nenhum alerta ou erro de conexão registrado desde que o servidor iniciou.
          </div>
        ) : (
          <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 max-h-56 overflow-y-auto">
            {diagnostics.slice(0, 12).map((item) => {
              const rowBg =
                item.level === 'error'
                  ? 'bg-red-50/40'
                  : item.level === 'warn'
                    ? 'bg-amber-50/35'
                    : 'bg-white';
              const levelLabel =
                item.level === 'error'
                  ? 'ERRO'
                  : item.level === 'warn'
                    ? 'ALERTA'
                    : 'INFO';
              const levelTextTone =
                item.level === 'error'
                  ? 'text-red-700'
                  : item.level === 'warn'
                    ? 'text-amber-800'
                    : 'text-slate-600';

              return (
                <div key={item.id} className={`px-3.5 py-2.5 text-xs space-y-0.5 ${rowBg}`}>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      {item.level === 'error' ? (
                        <AlertCircle className="h-3.5 w-3.5 text-red-700 shrink-0" />
                      ) : item.level === 'warn' ? (
                        <AlertTriangle className="h-3.5 w-3.5 text-amber-700 shrink-0" />
                      ) : (
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700 shrink-0" />
                      )}
                      <span className={`font-mono text-[10px] font-bold shrink-0 ${levelTextTone}`}>
                        {levelLabel}
                      </span>
                      <span className="font-medium text-slate-900 break-words">
                        {item.message}
                      </span>
                    </div>
                    <span className="font-mono text-[11px] text-slate-500 tabular-nums shrink-0">
                      {formatTimeShort(item.timestamp)}
                    </span>
                  </div>
                  {item.detail && (
                    <p className="font-mono text-[11px] text-slate-600 break-all pl-6">
                      {item.detail}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
});
