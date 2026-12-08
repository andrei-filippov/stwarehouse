import { useState, useEffect, useCallback, useRef } from 'react';
import { toast } from 'sonner';
import { supabase } from '../lib/supabase';
import { getCached, setCached, invalidateCache } from '../lib/queryCache';
import { debugLog, debugError } from '../lib/utils';
import { logAction } from './useAuditLogs';
import type { Estimate, EstimateItem } from '../types';
import {
  initOfflineDB,
  isOnline,
  saveEstimateLocal,
  getEstimatesLocal,
  deleteEstimateLocal,
  addToSyncQueue,
  getSyncQueue,
  markEstimateDeleted,
  getDeletedEstimates,
  clearDeletedEstimates
} from '../lib/offlineDB';
import { logger } from '../lib/logger';
import { isProxyMode } from './usePolling';
import { useRealtimeWithFallback } from './useRealtimeWithFallback';
import { useOptimisticMutation } from './useOptimisticMutation';

// Генерируем уникальный ID сессии для этой вкладки
const SESSION_ID = Math.random().toString(36).substring(2, 15);

export function useEstimates(companyId: string | undefined, activeTab?: string) {
  const [estimates, setEstimates] = useState<Estimate[]>([]);
  const [loading, setLoading] = useState(false);
  const [isOffline, setIsOffline] = useState(!isOnline());
  const currentEditingIdRef = useRef<string | null>(null);
  const optimistic = useOptimisticMutation(setEstimates);
  const fetchInProgressRef = useRef(false);
  const debounceTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Загрузка смет - в онлайн с сервера + локальные несинхронизированные, в оффлайн из кэша
  const fetchEstimates = useCallback(async (force = false) => {
    if (!companyId) return;

    const cacheKey = `fetchEstimates_${companyId}`;
    if (!force) {
      const cached = getCached<any[]>(cacheKey);
      if (cached) { 
        setEstimates(cached); 
        return; 
      }
    }
    if (fetchInProgressRef.current) {
      return;
    }
    fetchInProgressRef.current = true;
    setLoading(true);
    
    debugLog('[fetchEstimates] ========== START ==========', new Date().toISOString());
    
    try {
      // Всегда загружаем локальные сметы (на случай если есть несинхронизированные)
      debugLog('[fetchEstimates] Loading local estimates for company:', companyId);
      const localEstimates = await getEstimatesLocal(companyId);
      debugLog('[fetchEstimates] Local estimates:', localEstimates);
      const localOnly = localEstimates.filter(e => e && e.id); // Убираем пустые записи
      debugLog('[fetchEstimates] Filtered local estimates:', localOnly.length, localOnly);
      
      // Загружаем список удалённых локально смет (чтобы не показывать их снова)
      const deletedIds = await getDeletedEstimates();
      debugLog('[fetchEstimates] Deleted estimate IDs:', deletedIds);
      const isDeleted = (id: string) => deletedIds.includes(id);
      
      if (isOnline()) {
        // ОНЛАЙН: загружаем с сервера и мержим с локальными
        try {
          // Загружаем сметы БЕЗ join: один тяжёлый ответ с вложенными items
          // превышает лимит ответа Yandex Cloud Functions / API Gateway (502).
          // Позиции грузим отдельным запросом и склеиваем в памяти.
          let { data: estimatesData, error: estimatesError } = await supabase
            .from('estimates')
            .select(`
              id, user_id, event_name, venue, event_date, event_start_date, event_end_date,
              total, customer_id, customer_name, created_at, updated_at, status,
              creator_name, category_order, sections, color, is_editing, editing_by, editing_since, editing_session_id, editor_name,
              vat_included, vat_rate
            `)
            .eq('company_id', companyId)
            .order('created_at', { ascending: false })
            .limit(500);

          // Отдельно загружаем позиции смет. Раньше было N+1 (по запросу на смету,
          // пачками по 25 параллельно) — Yandex API Gateway отвечал 502 на такой burst.
          // Теперь грузим пачками через in.(...) — один запрос на 10 смет,
          // параллельно не более 3 запросов, с одним ретраем при сетевой ошибке.
          const attachItems = async (rows: any[] | null) => {
            const list = rows || [];
            const itemsByEstimate = new Map<string, any[]>();
            const ids = list.map((e: any) => e.id).filter(Boolean);

            const fetchChunk = async (chunk: string[], attempt = 1): Promise<Map<string, any[]>> => {
              try {
                const { data, error } = await supabase
                  .from('estimate_items')
                  .select('*')
                  .in('estimate_id', chunk)
                  .eq('company_id', companyId);
                if (error) throw error;
                const map = new Map<string, any[]>();
                chunk.forEach(id => map.set(id, []));
                (data || []).forEach((item: any) => {
                  const arr = map.get(item.estimate_id);
                  if (arr) arr.push(item);
                });
                return map;
              } catch (e) {
                // 502 от API Gateway приходит как TypeError: Failed to fetch — ретраим один раз
                if (attempt < 2) {
                  debugLog('[fetchEstimates] Retrying items chunk after error:', e);
                  await new Promise(r => setTimeout(r, 500));
                  return fetchChunk(chunk, attempt + 1);
                }
                throw e;
              }
            };

            const CHUNK_SIZE = 10;
            const PARALLEL = 3;
            for (let i = 0; i < ids.length; i += CHUNK_SIZE * PARALLEL) {
              const chunks: string[][] = [];
              for (let p = 0; p < PARALLEL; p++) {
                const chunk = ids.slice(i + p * CHUNK_SIZE, i + (p + 1) * CHUNK_SIZE);
                if (chunk.length) chunks.push(chunk);
              }
              const results = await Promise.all(chunks.map(c => fetchChunk(c)));
              results.forEach(map => {
                map.forEach((items, id) => itemsByEstimate.set(id, items));
              });
            }
            const totalItems = [...itemsByEstimate.values()].reduce((sum, arr) => sum + arr.length, 0);
            debugLog('[fetchEstimates] Total items loaded:', totalItems, 'for', ids.length, 'estimates');
            return list.map((e: any) => ({ ...e, items: itemsByEstimate.get(e.id) || [] }));
          };

          if (!estimatesError) {
            try {
              // @ts-ignore
              estimatesData = await attachItems(estimatesData);
            } catch (itemsError: any) {
              console.error('[fetchEstimates] Error loading estimate items:', itemsError?.message);
              estimatesError = itemsError;
            }
          }

          if (estimatesError) {
            console.error('[fetchEstimates] Error loading estimates:', estimatesError.message, estimatesError.code, estimatesError.details);
            // Fallback: пробуем загрузить с минимальным набором колонок
            debugLog('[fetchEstimates] Trying fallback with minimal columns...');
            const fallback = await supabase
              .from('estimates')
              .select('id, event_name, venue, event_date, total, status, created_at, updated_at, sections, vat_included, vat_rate')
              .eq('company_id', companyId)
              .order('created_at', { ascending: false })
              .limit(500);
            if (fallback.error) {
              console.error('[fetchEstimates] Fallback also failed:', fallback.error.message);
              throw estimatesError;
            }
            debugLog('[fetchEstimates] Fallback success, count:', fallback.data?.length);
            // @ts-ignore
            estimatesData = await attachItems(fallback.data);
          }
          
          console.log('[fetchEstimates] Loaded estimates with join:', estimatesData?.length, 'first estimate items:', estimatesData?.[0]?.items?.length);
          
          const data = (estimatesData || []).map(estimate => ({
            ...estimate,
            items: estimate.items || []
          }));
          
          // Фильтруем серверные данные - убираем удалённые локально
          const filteredServer = (data || []).filter(e => !isDeleted(e.id));
          
          // Дедуплицируем серверные данные по сигнатуре (event_name + event_date)
          // Если есть дубликаты, оставляем только первый (самый новый по created_at)
          const seenSignatures = new Set<string>();
          const deduplicatedServer = filteredServer.filter(e => {
            const signature = `${e.event_name?.toLowerCase().trim()}_${e.event_date}`;
            if (seenSignatures.has(signature)) {
              debugLog('[fetchEstimates] Removing server duplicate:', e.id, signature);
              return false;
            }
            seenSignatures.add(signature);
            return true;
          });
          
          // Мержим: серверные (без удалённых) + локальные НОВЫЕ (с local_* ID) которых нет на сервере
          // + локальные с серверными ID которые были изменены оффлайн (новее чем на сервере)
          const serverIds = new Set(deduplicatedServer.map(e => e.id));
          const serverDataMap = new Map(deduplicatedServer.map(e => [e.id, e]));
          
          // Разделяем локальные записи:
          // 1. Новые созданные офлайн (local_*) - показываем если нет на сервере
          // 2. Скопированные с сервера (обычные ID) - удаляем из локальной базы если нет на сервере
          // 3. Изменённые оффлайн (серверный ID но новая дата) - показываем локальную версию
          const modifiedOffline: Estimate[] = [];
          const newLocal = localOnly.filter(e => {
            const isNewOffline = e.id?.startsWith('local_');
            const existsOnServer = serverIds.has(e.id);
            
            if (isNewOffline && !existsOnServer) {
              return true; // Новая офлайн запись - показываем
            }
            
            if (!isNewOffline && !existsOnServer) {
              // Запись была удалена на сервере - удаляем из локальной базы
              debugLog('[fetchEstimates] Removing locally cached estimate deleted on server:', e.id);
              deleteEstimateLocal(e.id).catch(console.error);
              return false;
            }
            
            // Смета с серверным ID существует на сервере
            // Проверяем, была ли она изменена оффлайн (локальная версия новее)
            if (!isNewOffline && existsOnServer) {
              const serverVersion = serverDataMap.get(e.id);
              const localUpdated = new Date(e.updated_at || 0).getTime();
              const serverUpdated = new Date(serverVersion?.updated_at || 0).getTime();
              
              // Если локальная версия новее на более чем 5 секунд - используем её
              if (localUpdated > serverUpdated + 5000) {
                debugLog('[fetchEstimates] Local version is newer, will use local:', e.id);
                modifiedOffline.push(e);
                return false; // Не включаем в newLocal, добавим отдельно
              }
            }
            
            return false; // Уже есть на сервере
          });
          
          // Убираем дубликаты: если локальная запись похожа на серверную (по имени события и дате),
          // считаем что это дубль и удаляем из локальной базы
          const serverSignatures = new Set(
            deduplicatedServer.map(e => `${e.event_name?.toLowerCase().trim()}_${e.event_date}`)
          );
          const uniqueLocal = newLocal.filter(local => {
            const signature = `${local.event_name?.toLowerCase().trim()}_${local.event_date}`;
            // Если есть такая же на сервере - удаляем локальную из базы и пропускаем
            if (serverSignatures.has(signature)) {
              debugLog('[fetchEstimates] Removing duplicate local estimate:', local.id);
              deleteEstimateLocal(local.id).catch(console.error);
              return false;
            }
            return true;
          });
          
          // Сначала локальные изменённые оффлайн (приоритет), потом новые local_*, потом серверные
          const modifiedOfflineIds = new Set(modifiedOffline.map(e => e.id));
          const serverWithoutModified = deduplicatedServer.filter(e => !modifiedOfflineIds.has(e.id));
          const merged = [...modifiedOffline, ...uniqueLocal, ...serverWithoutModified];
          
          // Финальная защита: убираем дубликаты по ID (первый имеет приоритет)
          const seenIds = new Set<string>();
          const deduplicated = merged.filter(e => {
            if (seenIds.has(e.id)) {
              debugLog('[fetchEstimates] Removing duplicate by ID:', e.id);
              return false;
            }
            seenIds.add(e.id);
            return true;
          });
          
          debugLog('[fetchEstimates] Setting estimates:', deduplicated.length, 'estimates with items');
          setEstimates(deduplicated);
          setCached(cacheKey, deduplicated);
          
          // СОХРАНЯЕМ серверные данные в локальную базу для офлайн-доступа
          // Перезаписываем существующие локальные записи, если серверная версия актуальнее
          const localDataMap = new Map(localOnly.map(e => [e.id, e]));
          
          // Удаляем локальные дубликаты (по содержимому) перед кэшированием
          for (const localEstimate of localOnly) {
            if (localEstimate.id?.startsWith('local_')) {
              // Ищем серверную копию по названию и дате
              const serverDuplicate = deduplicatedServer.find(
                e => e.event_name === localEstimate.event_name && 
                     e.event_date === localEstimate.event_date
              );
              if (serverDuplicate) {
                debugLog('[fetchEstimates] Removing local duplicate:', localEstimate.id);
                await deleteEstimateLocal(localEstimate.id);
              }
            }
          }
          
          // Кэшируем серверные данные
          // НЕ кэшируем сметы, которые были изменены оффлайн (modifiedOffline)
          // Перезаписываем существующие локальные копии, если серверная версия новее или такая же
          for (const estimate of deduplicatedServer) {
            if (!estimate.id?.startsWith('local_') && !modifiedOfflineIds.has(estimate.id)) {
              const localVersion = localDataMap.get(estimate.id);
              const localUpdated = localVersion ? new Date(localVersion.updated_at || 0).getTime() : 0;
              const serverUpdated = new Date(estimate.updated_at || 0).getTime();
              
              // Кэшируем если нет локальной копии или серверная версия актуальнее
              if (!localVersion || serverUpdated >= localUpdated) {
                try {
                  await saveEstimateLocal(estimate, companyId);
                  debugLog('[fetchEstimates] Cached server estimate:', estimate.id, 'items:', estimate.items?.length, 'forced:', !!localVersion);
                } catch (saveErr) {
                  logger.warn('[fetchEstimates] Failed to cache estimate:', estimate.id, saveErr);
                }
              }
            }
          }
        } catch (err) {
          // Ошибка сети (503 и т.д.) - показываем только локальные
          debugLog('[fetchEstimates] Network error, showing local data');
          setEstimates(localOnly);
        }
      } else {
        // ОФФЛАЙН: показываем только локальные сметы (без удалённых)
        debugLog('[fetchEstimates] Offline mode, showing local data');
        setEstimates(localOnly.filter(e => !isDeleted(e.id)));
      }
    } catch (e) {
      console.error('[fetchEstimates] Error loading estimates:', e);
      setEstimates([]);
    } finally {
      setLoading(false);
      fetchInProgressRef.current = false;
      debugLog('[fetchEstimates] ========== END ==========', new Date().toISOString());
    }
  }, [companyId]);

  // Устанавливаем статус "редактируется" при открытии сметы
  const startEditing = useCallback(async (estimateId: string) => {
    if (!companyId) return { error: new Error('No company selected') };
    
    currentEditingIdRef.current = estimateId;
    
    // Пропускаем для локальных смет или в оффлайн режиме
    const isLocalId = estimateId.startsWith('local_');
    if (isLocalId || !isOnline()) return { error: null };
    
    // Логируем просмотр сметы
    const estimate = estimates.find(e => e.id === estimateId);
    if (estimate) {
      logAction('view', 'estimate', estimateId, estimate.event_name, undefined, undefined, companyId)
        .then(r => { if (r.error) console.error('[Audit] View log failed:', r.error); })
        .catch(e => console.error('[Audit] View log error:', e));
    } else {
      console.warn('[Audit] Cannot log view - estimate not found in state:', estimateId);
    }

    const { error } = await supabase
      .from('estimates')
      .update({
        is_editing: true,
        editing_by: (await supabase.auth.getUser()).data.user?.id,
        editing_since: new Date().toISOString(),
        editing_session_id: SESSION_ID
      })
      .eq('id', estimateId);
    
    return { error };
  }, [companyId, estimates]);

  // Снимаем статус "редактируется" при закрытии сметы
  const stopEditing = useCallback(async (estimateId: string) => {
    if (!companyId) return { error: new Error('No company selected') };
    
    if (currentEditingIdRef.current === estimateId) {
      currentEditingIdRef.current = null;
    }
    
    // Пропускаем для локальных смет или в оффлайн режиме
    const isLocalId = estimateId.startsWith('local_');
    if (isLocalId || !isOnline()) return { error: null };
    
    const { error } = await supabase
      .from('estimates')
      .update({
        is_editing: false,
        editing_by: null,
        editing_since: null,
        editing_session_id: null
      })
      .eq('id', estimateId);
    
    return { error };
  }, [companyId]);

  // Создание сметы с поддержкой оффлайн
  const createEstimate = useCallback(async (
    estimate: Partial<Estimate>, 
    items: Partial<EstimateItem>[],
    userId: string,
    creatorName?: string,
    categoryOrder?: string[]
  ) => {
    if (!companyId) return { error: new Error('No company selected') };
    
    // Убедимся что IndexedDB инициализирован
    await initOfflineDB();
    
    try {
      // Генерируем локальный ID для оффлайн-создания
      const localId = `local_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
      
      const estimateData = {
        ...estimate,
        id: localId,
        company_id: companyId,
        user_id: userId,
        creator_name: creatorName,
        category_order: categoryOrder || [],
        sections: estimate.sections || [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        items: items.map((item, index) => ({
          ...item,
          id: `local_item_${Date.now()}_${index}`,
          estimate_id: localId,
          company_id: companyId,
          order_index: index
        }))
      };
      
      // Optimistic add to UI
      optimistic.add(estimateData as Estimate);
      
      if (isOnline()) {
        try {
          // Пробуем сохранить на сервер
          const { id, items: _, ...estimateClean } = estimateData;
          
          const { data: newEstimate, error: estimateError } = await supabase
            .from('estimates')
            .insert({
              ...estimateClean,
              company_id: companyId,
              user_id: userId,
              creator_name: creatorName,
              category_order: categoryOrder || [],
              sections: estimate.sections || []
            })
            .select()
            .single();

          if (estimateError) throw estimateError;

          // Создаём позиции атомарно через RPC
          if (items.length > 0) {
            const itemsPayload = items.map((item, index) => {
              const payload = { ...item, estimate_id: newEstimate.id, company_id: companyId, order_index: index };
              delete payload.id;
              return payload;
            });

            const { error: itemsError } = await supabase.rpc('replace_estimate_items', {
              p_estimate_id: newEstimate.id,
              p_company_id: companyId,
              p_items: itemsPayload
            });

            if (itemsError) throw itemsError;
          }

          // Replace temp with real data, preserving items from optimistic estimate
          // because server response from .select().single() doesn't include joined items
          optimistic.update(localId, { ...newEstimate, items: estimateData.items });
          toast.success('Смета создана');
          
          // Fetch full data in background to get server-side items and ensure consistency
          // Don't await — let UI update immediately
          fetchEstimates(true);
          
          return { error: null, data: newEstimate };
        } catch (err: any) {
          // Если ошибка сети - переключаемся на оффлайн режим
          debugError('Error creating estimate online:', err);
          toast.error('Ошибка создания сметы на сервере', { description: err.message });
          // Продолжаем в оффлайн-блок ниже
        }
      }
      
      // ОФФЛАЙН режим (или fallback при ошибке сети)
        debugLog('[createEstimate] Creating estimate offline, localId:', localId, 'items count:', items?.length || 0);
        try {
          // ОФФЛАЙН - сохраняем только локально и в очередь
          debugLog('[createEstimate] Calling saveEstimateLocal...');
          await saveEstimateLocal(estimateData, companyId);
          debugLog('[createEstimate] Saved to local DB successfully');
          debugLog('[createEstimate] Calling addToSyncQueue...');
          await addToSyncQueue('estimates', 'create', estimateData);
          debugLog('[createEstimate] Added to sync queue successfully');
        } catch (e) {
          console.error('[createEstimate] Error saving offline:', e);
          toast.error('Ошибка сохранения офлайн', { description: String(e) });
        }
        // Фильтруем пустые позиции и добавляем в очередь только если есть валидные
        const validItems = items.filter(item => item.name || item.equipment_id);
        if (validItems.length > 0) {
          debugLog('[createEstimate] Adding items to sync queue:', validItems.length);
          await addToSyncQueue('estimate_items', 'create', { 
            estimateId: localId,
            items: estimateData.items,
            company_id: companyId
          });
        } else {
          debugLog('[createEstimate] No valid items to add to queue');
        }
        
        // Обновляем UI только локальными данными
        setEstimates(prev => [estimateData as Estimate, ...prev]);
        
        toast.info('Смета сохранена офлайн', {
          description: 'Будет синхронизирована при подключении'
        });
        return { error: null, data: estimateData, queued: true };
    } catch (err: any) {
      toast.error('Ошибка при создании сметы', { description: err.message });
      return { error: err };
    }
  }, [companyId, fetchEstimates]);

  // Обновление сметы с поддержкой оффлайн
  const updateEstimate = useCallback(async (
    id: string, 
    estimate: Partial<Estimate>, 
    items: Partial<EstimateItem>[],
    userId: string,
    categoryOrder?: string[]
  ) => {
    if (!companyId) return { error: new Error('No company selected') };
    
    console.log('[updateEstimate] Called with id:', id, 'items count:', items.length);
    console.log('[updateEstimate] Items:', items);
    
    try {
      const estimateData = {
        ...estimate,
        id,
        company_id: companyId,
        category_order: categoryOrder || [],
        sections: estimate.sections || [],
        updated_at: new Date().toISOString(),
        items: items.map((item, index) => ({
          ...item,
          estimate_id: id,
          company_id: companyId,
          order_index: index
        }))
      };
      
      // Проверяем, локальная ли это смета
      const isLocalId = id.startsWith('local_');
      let useOffline = false;
      
      if (isOnline() && !isLocalId) {
        try {
          // Пробуем обновить на сервере
          console.log('[updateEstimate] Updating estimate:', id);
          const { error: estimateError } = await supabase
            .from('estimates')
            .update({
              ...estimate,
              category_order: categoryOrder || [],
              sections: estimate.sections || []
            })
            .eq('id', id)
            .eq('company_id', companyId);

          if (estimateError) {
            console.error('[updateEstimate] Estimate update error:', estimateError);
            throw estimateError;
          }
          console.log('[updateEstimate] Estimate updated successfully');

          // Атомарно заменяем позиции через RPC (DELETE + INSERT в одной транзакции)
          // Если вставка упадёт, откатится и DELETE, и старые items останутся.
          console.log('[updateEstimate] Replacing items atomically for estimate:', id, 'count:', items.length);
          const itemsPayload = items.map((item, index) => {
            const payload = { ...item, estimate_id: id, company_id: companyId, order_index: index };
            delete payload.id;
            return payload;
          });

          const { error: itemsError } = await supabase.rpc('replace_estimate_items', {
            p_estimate_id: id,
            p_company_id: companyId,
            p_items: itemsPayload
          });

          if (itemsError) {
            console.error('[updateEstimate] Items replace error:', itemsError);
            throw itemsError;
          }
          console.log('[updateEstimate] Items replaced successfully');

          // Удаляем локальную версию если была (чтобы не было конфликтов)
          await deleteEstimateLocal(id).catch(() => {});

          invalidateCache(`fetchEstimates_${companyId}`);
          await fetchEstimates();
          toast.success('Смета обновлена');
          return { error: null };
        } catch (err: any) {
          // Проверяем тип ошибки
          const isNetworkError = err.message?.includes('fetch') || 
                                err.message?.includes('network') || 
                                err.code === 'NETWORK_ERROR';
          const isServerError = err.status === 500 || err.status === 503;
          
          // Если это ошибка клиента (400), показываем ошибку и не переходим в офлайн
          if (err.status === 400) {
            console.error('Validation error (400):', err);
            toast.error('Ошибка сохранения', { 
              description: err.message || 'Проверьте данные и попробуйте снова' 
            });
            return { error: err };
          }
          
          // Только при сетевых ошибках переходим в офлайн
          if (isNetworkError || isServerError) {
            debugLog('Network error, switching to offline mode:', err);
            useOffline = true;
          } else {
            // Другие ошибки - показываем и выходим
            throw err;
          }
        }
      } else {
        // Нет сети или локальная смета
        useOffline = true;
      }
      
      // ОФФЛАЙН режим (только если useOffline = true)
      if (useOffline) {
        await saveEstimateLocal(estimateData, companyId);
        await addToSyncQueue('estimates', isLocalId ? 'create' : 'update', estimateData);
        debugLog('[updateEstimate] Adding estimate_items to queue:', id, 'items:', estimateData.items?.length);
        await addToSyncQueue('estimate_items', 'create', {
          estimateId: id,
          items: estimateData.items,
          company_id: companyId
        });
        
        // Обновляем UI
        setEstimates(prev => prev.map(e => e.id === id ? estimateData as Estimate : e));
        
        toast.info('Смета обновлена офлайн', {
          description: 'Будет синхронизирована при подключении'
        });
        return { error: null, queued: true };
      }
    } catch (err: any) {
      toast.error('Ошибка при обновлении сметы', { description: err.message });
      return { error: err };
    }
  }, [companyId, fetchEstimates]);

  // Удаление сметы с поддержкой оффлайн
  const deleteEstimate = useCallback(async (id: string) => {
    if (!companyId) return { error: new Error('No company selected') };
    
    // Optimistic remove
    optimistic.remove(id);
    
    try {
      const isLocalId = id.startsWith('local_');
      
      if (isOnline() && !isLocalId) {
        try {
          // Онлайн - удаляем с сервера
          const { error } = await supabase
            .from('estimates')
            .delete()
            .eq('id', id)
            .eq('company_id', companyId);

          if (error) {
            debugError('Delete estimate error:', error);
            throw error;
          }
          
          toast.success('Смета удалена');
          invalidateCache(`fetchEstimates_${companyId}`);
          return { error: null };
        } catch (err: any) {
          debugError('Failed to delete estimate from server:', err);
          // Don't fallback to offline for permission errors
          if (err.message?.includes('permission') || err.code === '42501') {
            toast.error('Нет прав на удаление сметы');
            return { error: err };
          }
          debugLog('Network error, switching to offline mode:', err);
        }
      }
      
      // Оффлайн или fallback
      await deleteEstimateLocal(id);
      
      // Помечаем как удалённую (чтобы не появлялась снова при загрузке)
      await markEstimateDeleted(id);
      
      if (!isLocalId) {
        await addToSyncQueue('estimates', 'delete', { id });
      }
      
      // Обновляем UI
      setEstimates(prev => prev.filter(e => e.id !== id));
      
      toast.success('Смета удалена');
      return { error: null };
    } catch (err: any) {
      toast.error('Ошибка при удалении сметы', { description: err.message });
      return { error: err };
    }
  }, [companyId]);

  // Обновление статуса сметы (для аналитики)
  const updateEstimateStatus = useCallback(async (id: string, status: 'draft' | 'pending' | 'approved' | 'completed' | 'cancelled') => {
    if (!companyId) return { error: new Error('No company selected') };
    
    try {
      const isLocalId = id.startsWith('local_');
      
      if (isOnline() && !isLocalId) {
        try {
          const { error } = await supabase
            .from('estimates')
            .update({ status, updated_at: new Date().toISOString() })
            .eq('id', id)
            .eq('company_id', companyId);

          if (error) throw error;

          // Обновляем UI
          invalidateCache(`fetchEstimates_${companyId}`);
          setEstimates(prev => prev.map(e => e.id === id ? { ...e, status } as Estimate : e));
          toast.success('Статус обновлён');
          return { error: null };
        } catch (err) {
          // Fallback к локальному обновлению
        }
      }
      
      // Офлайн режим - обновляем локально
      const localEstimates = await getEstimatesLocal(companyId);
      const estimate = localEstimates.find(e => e.id === id);
      
      if (estimate) {
        const updatedEstimate = { ...estimate, status, updated_at: new Date().toISOString() };
        await saveEstimateLocal(updatedEstimate, companyId);
        await addToSyncQueue('estimates', 'update', updatedEstimate);
        
        setEstimates(prev => prev.map(e => e.id === id ? updatedEstimate as Estimate : e));
        toast.info('Статус обновлён офлайн');
        return { error: null, queued: true };
      }
      
      return { error: new Error('Смета не найдена') };
    } catch (err: any) {
      toast.error('Ошибка при обновлении статуса', { description: err.message });
      return { error: err };
    }
  }, [companyId]);

  // Отслеживание статуса сети
  useEffect(() => {
    const handleOnline = () => {
      setIsOffline(false);
      toast.success('Подключение восстановлено');
      // Задержка перед fetchEstimates чтобы дать время на синхронизацию
      // (useOfflineSync запускает syncData при восстановлении сети)
      setTimeout(() => {
        // Проверяем что синхронизация не в процессе
        if (!(window as any).__syncing) {
          fetchEstimates();
        } else {
          debugLog('[handleOnline] Sync in progress, skipping fetchEstimates');
        }
      }, 2000);
    };
    
    const handleOffline = () => {
      setIsOffline(true);
      toast.warning('Нет подключения');
      // Переключаемся на локальные данные
      fetchEstimates();
    };
    
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [fetchEstimates]);

  useEffect(() => {
    fetchEstimates();
  }, [fetchEstimates]);

  // Debounced fetch для realtime подписки
  // Задержка увеличена до 1.5с чтобы избежать race condition с синхронизацией
  const debouncedFetchEstimates = useCallback(() => {
    // Проверяем глобальный флаг синхронизации из useOfflineSync
    if ((window as any).__syncing) {
      debugLog('[debouncedFetchEstimates] Sync in progress (global), skipping');
      return;
    }
    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current);
    }
    debounceTimeoutRef.current = setTimeout(() => {
      if (!(window as any).__syncing) {
        // Realtime событие = данные изменились, кэш гарантированно устарел
        if (companyId) invalidateCache(`fetchEstimates_${companyId}`);
        fetchEstimates();
      }
    }, 1500);
  }, [fetchEstimates, companyId]);

  // Realtime on Vercel, smart polling on Yandex proxy
  useRealtimeWithFallback({
    channelName: 'estimates-changes',
    companyId,
    tables: [
      { 
        table: 'estimates', 
        filter: `company_id=eq.${companyId}`,
        onChange: () => {
          if ((window as any).__syncing) return;
          debouncedFetchEstimates();
        }
      },
      { 
        table: 'estimate_items', 
        filter: `company_id=eq.${companyId}`,
        onChange: () => {
          if ((window as any).__syncing) return;
          debouncedFetchEstimates();
        }
      },
    ],
    pollingIntervalMs: 120000, // 2 min for estimates
  });

  // Очистка при размонтировании
  useEffect(() => {
    return () => {
      if (currentEditingIdRef.current && isOnline()) {
        stopEditing(currentEditingIdRef.current);
      }
    };
  }, [stopEditing]);

  // Загрузка items для конкретной сметы напрямую из Supabase
  const fetchEstimateItems = useCallback(async (estimateId: string) => {
    if (!companyId) return { error: new Error('No company selected'), items: [] as EstimateItem[] };
    
    try {
      const { data: items, error } = await supabase
        .from('estimate_items')
        .select('*')
        .eq('estimate_id', estimateId)
        .eq('company_id', companyId);
      
      if (error) {
        console.error('[fetchEstimateItems] Error:', error);
        return { error, items: [] as EstimateItem[] };
      }
      
      console.log('[fetchEstimateItems] Loaded', items?.length || 0, 'items for estimate:', estimateId);
      return { error: null, items: (items || []) as EstimateItem[] };
    } catch (e) {
      console.error('[fetchEstimateItems] Exception:', e);
      return { error: e, items: [] as EstimateItem[] };
    }
  }, [companyId]);

  return {
    estimates,
    loading,
    isOffline,
    createEstimate,
    updateEstimate,
    deleteEstimate,
    updateEstimateStatus,
    startEditing,
    stopEditing,
    refresh: fetchEstimates,
    fetchEstimateItems
  };
}

