import { AlertCircle, AlertTriangle, CheckCircle2, Clock, Loader2, Search, Trash2 } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import type { BotStateSnapshot } from '../types/bot.ts';

interface HistoryLogsProps {
  botState: BotStateSnapshot;
  onClearLogs: () => Promise<void>;
}

type LogFilter = 'all' | 'whatsapp' | 'error' | 'diagnostics';

export const HistoryLogs = memo(function HistoryLogs({
  botState,
  onClearLogs,
}: HistoryLogsProps) {
  const [filter, setFilter] = useState<LogFilter>('all');
  const [query, setQuery] = useState('');
  const [clearing, setClearing] = useState(false);

  const diagnostics = botState.diagnostics ?? [];
  const activeNowCount = botState.queue?.activeCount ?? 0;
  const waitingNowCount = botState.queue?.waitingCount ?? 0;
  const totalQueueCount = botState.queue?.totalCount ?? 0;
  const maxQueueSize = botState.queue?.maxSize ?? 30;

  const filteredDiagnostics = useMemo(() => {
    const q = query.trim().toLowerCase();
    return diagnostics.filter((item) => {
      if (!q) return true;
      const hay = `${item.category} ${item.message} ${item.detail || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [diagnostics, query]);

  const filteredLogs = useMemo(() => {
    if (filter === 'diagnostics') return [];
    const q = query.trim().toLowerCase();
    return botState.logs.filter((item) => {
      if (filter === 'whatsapp' && item.source !== 'whatsapp') return false;
      if (filter === 'error' && item.status !== 'error') return false;
      if (q) {
        const hay = `${item.sender} ${item.command} ${item.errorMessage || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [botState.logs, filter, query]);

  async function handleClear() {
    setClearing(true);
    try {
      await onClearLogs();
    } finally {
      setClearing(false);
    }
  }

  return (
    <div className="space-y-6 sm:space-y-8">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-slate-900">
            Histórico de Conversões
          </h1>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs sm:text-sm text-slate-600">
            <span>
              Total: <strong className="font-mono text-slate-900 tabular-nums">{botState.stats.totalStickers}</strong> figurinhas
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Duração média: <strong className="font-mono text-slate-900 tabular-nums">{botState.stats.avgDurationSec}s</strong>
            </span>
          </div>
        </div>

        {botState.logs.length > 0 && (
          <button
            type="button"
            onClick={handleClear}
            disabled={clearing}
            className="inline-flex min-h-[44px] sm:min-h-0 items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 w-full sm:w-auto"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Limpar histórico
          </button>
        )}
      </div>

      {/* Live Metrics Strip (2x2 on mobile, 4 cols on desktop) */}
      <section
        aria-label="Resumo em tempo real"
        className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 sm:gap-4"
      >
        <div className="rounded-xl border border-slate-200 bg-white px-3.5 py-3 sm:p-4">
          <p className="text-xs font-medium text-slate-500">Com som</p>
          <p className="mt-1 font-mono text-2xl font-semibold text-emerald-700 tabular-nums">
            {botState.stats.totalWithAudio}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 truncate">
            Figurinhas c/ áudio
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white px-3.5 py-3 sm:p-4">
          <p className="text-xs font-medium text-slate-500">Sem som</p>
          <p className="mt-1 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
            {botState.stats.totalWithoutAudio}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 truncate">
            Fotos e GIFs
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white px-3.5 py-3 sm:p-4">
          <p className="text-xs font-medium text-slate-500">Com erro</p>
          <p
            className={`mt-1 font-mono text-2xl font-semibold tabular-nums ${
              botState.stats.totalErrors > 0 ? 'text-red-700' : 'text-slate-900'
            }`}
          >
            {botState.stats.totalErrors}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 truncate">
            Falhas registradas
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white px-3.5 py-3 sm:p-4">
          <p className="text-xs font-medium text-slate-500">Fazendo agora</p>
          <p
            className={`mt-1 font-mono text-2xl font-semibold tabular-nums ${
              activeNowCount > 0 ? 'text-emerald-700' : 'text-slate-900'
            }`}
          >
            {activeNowCount}
          </p>
          <p className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums truncate">
            {waitingNowCount > 0
              ? `${waitingNowCount} na fila · ${totalQueueCount}/${maxQueueSize}`
              : activeNowCount > 0
                ? `Em andamento · ${activeNowCount}/${maxQueueSize}`
                : `Fila livre · 0/${maxQueueSize}`}
          </p>
        </div>
      </section>

      {/* Live Queue Status */}
      {botState.queue && botState.queue.totalCount > 0 && (
        <section className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-4 sm:p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 text-emerald-700 shrink-0" />
              <h2 className="text-sm font-semibold text-slate-900">
                Fila de pedidos em andamento
              </h2>
            </div>
            <span className="font-mono text-xs font-semibold text-emerald-800 tabular-nums">
              {botState.queue.totalCount} / {botState.queue.maxSize} na fila
            </span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {botState.queue.items.map((item) => (
              <div
                key={`${item.position}-${item.sender}`}
                className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-xs"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-mono font-semibold text-slate-500 tabular-nums shrink-0">
                    #{item.position}
                  </span>
                  <span className="font-medium text-slate-900 truncate">{item.sender}</span>
                </div>
                <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-600 shrink-0">
                  {item.status === 'processing' && (
                    <Loader2 className="h-3 w-3 animate-spin text-emerald-700" />
                  )}
                  {item.status === 'processing' ? 'Fazendo' : 'Na fila'}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Filter bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="grid grid-cols-4 sm:flex items-center gap-1 rounded-lg bg-slate-100 p-1 w-full sm:w-fit">
          {(
            [
              { id: 'all', label: 'Todas' },
              { id: 'whatsapp', label: 'WhatsApp' },
              { id: 'error', label: 'Com erro' },
              {
                id: 'diagnostics',
                label: diagnostics.length > 0 ? `Alertas (${diagnostics.length})` : 'Alertas',
              },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={`min-h-[38px] sm:min-h-0 rounded-md px-1.5 sm:px-3 py-1.5 text-[11px] sm:text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                filter === tab.id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              filter === 'diagnostics'
                ? 'Buscar alerta ou código de erro...'
                : 'Buscar remetente ou comando...'
            }
            className="w-full min-h-[44px] sm:min-h-0 rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-base sm:text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-700 focus:outline-none"
          />
        </div>
      </div>

      {/* Diagnostics View OR Data Table / Empty State */}
      {filter === 'diagnostics' ? (
        filteredDiagnostics.length === 0 ? (
          <div className="rounded-xl border border-slate-200 bg-white p-8 sm:p-12 text-center">
            <p className="text-base font-semibold text-slate-900">
              {diagnostics.length === 0
                ? 'Nenhum alerta registrado até agora'
                : 'Nenhum alerta encontrado para esta busca'}
            </p>
            <p className="mt-1 text-sm text-slate-500 max-w-md mx-auto">
              Quedas de conexão, falhas ao descriptografar mensagens, erros do WhatsApp e atrasos de entrega aparecem aqui automaticamente.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white">
            {filteredDiagnostics.map((item) => (
              <div key={item.id} className="p-3.5 sm:px-5 sm:py-3.5 space-y-1">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2 min-w-0">
                    {item.level === 'error' ? (
                      <AlertCircle className="h-4 w-4 text-red-700 shrink-0 mt-0.5" />
                    ) : item.level === 'warn' ? (
                      <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                    ) : (
                      <CheckCircle2 className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5" />
                    )}
                    <span className="text-sm font-medium text-slate-900 break-words">
                      {item.message}
                    </span>
                  </div>
                  <span className="font-mono text-xs text-slate-500 tabular-nums shrink-0">
                    {new Date(item.timestamp).toLocaleTimeString('pt-BR', {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </span>
                </div>
                {item.detail && (
                  <p className="pl-6 font-mono text-xs text-slate-600 break-all">{item.detail}</p>
                )}
              </div>
            ))}
          </div>
        )
      ) : filteredLogs.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 sm:p-12 text-center">
          <p className="text-base font-semibold text-slate-900">
            {botState.logs.length === 0
              ? 'Nenhuma conversão registrada ainda'
              : 'Nenhum registro encontrado para este filtro'}
          </p>
          <p className="mt-1 text-sm text-slate-500 max-w-md mx-auto">
            {botState.logs.length === 0
              ? 'Quando alguém enviar um vídeo ou foto no WhatsApp do bot, os detalhes aparecerão aqui.'
              : 'Tente limpar a busca ou selecionar outro filtro de origem.'}
          </p>
        </div>
      ) : (
        <>
          {/* Mobile Compact List View */}
          <div className="md:hidden divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white">
            {filteredLogs.map((log) => {
              const platformLabel =
                log.platform === 'tiktok'
                  ? 'TikTok'
                  : log.platform === 'instagram'
                    ? 'Instagram'
                    : log.platform === 'twitter'
                      ? 'Twitter/X'
                      : log.source === 'whatsapp'
                        ? 'WhatsApp'
                        : 'Estúdio';
              const timeStr = new Date(log.timestamp).toLocaleTimeString('pt-BR', {
                hour: '2-digit',
                minute: '2-digit',
              });

              return (
                <div key={log.id} className="p-3.5 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-slate-900 truncate">
                      {log.sender}
                    </span>
                    {log.status === 'success' ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 shrink-0">
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                        {log.hasAudio ? 'Com som' : 'Sem som'}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-red-700 shrink-0">
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                        Erro
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-slate-500 font-mono tabular-nums">
                    <span className="text-slate-700 font-sans font-medium">{platformLabel}</span>
                    <span aria-hidden="true">·</span>
                    <span>{log.command}</span>
                    <span aria-hidden="true">·</span>
                    <span>{timeStr}</span>
                    {log.durationSec > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{log.durationSec}s</span>
                      </>
                    )}
                    {log.webpSizeKb > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{log.webpSizeKb}KB</span>
                      </>
                    )}
                  </div>

                  {log.status === 'error' && log.errorMessage && (
                    <p className="text-xs text-red-700 break-words">{log.errorMessage}</p>
                  )}
                </div>
              );
            })}
          </div>

          {/* Desktop Data Table */}
          <div className="hidden md:block overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th className="px-4 py-3">Horário</th>
                  <th className="px-4 py-3">Origem / Remetente</th>
                  <th className="px-4 py-3">Comando</th>
                  <th className="px-4 py-3 text-right">Duração</th>
                  <th className="px-4 py-3 text-right">WebP</th>
                  <th className="px-4 py-3 text-right">Áudio Opus</th>
                  <th className="px-4 py-3">Resultado</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {filteredLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50/70 transition-colors">
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-500 whitespace-nowrap tabular-nums">
                      {new Date(log.timestamp).toLocaleTimeString('pt-BR', {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="text-sm font-medium text-slate-900">{log.sender}</div>
                      <div className="text-xs text-slate-500">
                        {log.platform === 'tiktok'
                          ? 'TikTok'
                          : log.platform === 'instagram'
                            ? 'Instagram'
                            : log.platform === 'twitter'
                              ? 'Twitter / X'
                              : log.source === 'whatsapp'
                                ? 'WhatsApp'
                                : 'Estúdio Web'}{' '}
                        · {log.mediaType === 'video' ? 'Vídeo' : 'Imagem'}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-700 whitespace-nowrap">
                      {log.command}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                      {log.durationSec > 0 ? `${log.durationSec}s` : '—'}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                      {log.webpSizeKb > 0 ? `${log.webpSizeKb} KB` : '—'}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                      {log.hasAudio && log.audioSizeKb > 0 ? `${log.audioSizeKb} KB` : '—'}
                    </td>
                    <td className="px-4 py-2.5 text-xs whitespace-nowrap">
                      {log.status === 'success' ? (
                        <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700">
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                          {log.hasAudio ? 'Com som' : 'Sem som'}
                        </span>
                      ) : (
                        <span
                          title={log.errorMessage}
                          className="inline-flex items-center gap-1.5 font-medium text-red-700"
                        >
                          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                          Falha
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
});
