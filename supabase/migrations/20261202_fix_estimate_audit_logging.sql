-- ============================================
-- Фикс аудита смет: после повторного применения старого
-- supabase_add_audit_logs.sql функция log_estimate_changes
-- откатилась на версию без company_id — новые записи писались
-- с company_id = NULL и не видны в журнале (фильтр по компании).
-- Идемпотентно: можно выполнять повторно.
-- ============================================

-- 1. create_audit_log с поддержкой company_id (7 аргументов)
CREATE OR REPLACE FUNCTION create_audit_log(
  p_action TEXT,
  p_entity_type TEXT,
  p_entity_id UUID DEFAULT NULL,
  p_entity_name TEXT DEFAULT NULL,
  p_old_data JSONB DEFAULT NULL,
  p_new_data JSONB DEFAULT NULL,
  p_company_id UUID DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_log_id UUID;
  v_user_id UUID;
  v_user_name TEXT;
  v_user_email TEXT;
  v_ip TEXT;
  v_ua TEXT;
  v_company_id UUID;
BEGIN
  v_user_id := auth.uid();

  SELECT p.name, p.email
  INTO v_user_name, v_user_email
  FROM profiles p
  WHERE p.id = v_user_id;

  IF p_company_id IS NULL THEN
    SELECT company_id INTO v_company_id
    FROM company_members
    WHERE user_id = v_user_id
      AND status = 'active'
    ORDER BY created_at DESC
    LIMIT 1;
  ELSE
    v_company_id := p_company_id;
  END IF;

  BEGIN
    v_ip := current_setting('request.headers', true)::jsonb->>'x-forwarded-for';
    IF v_ip IS NULL OR v_ip = '' THEN
      v_ip := current_setting('request.headers', true)::jsonb->>'x-real-ip';
    END IF;
    v_ua := current_setting('request.headers', true)::jsonb->>'user-agent';
  EXCEPTION WHEN OTHERS THEN
    v_ip := NULL;
    v_ua := NULL;
  END;

  INSERT INTO audit_logs (
    user_id, user_name, user_email,
    action, entity_type, entity_id, entity_name,
    old_data, new_data,
    ip_address, user_agent,
    company_id
  ) VALUES (
    v_user_id, v_user_name, v_user_email,
    p_action, p_entity_type, p_entity_id, p_entity_name,
    p_old_data, p_new_data,
    v_ip, v_ua,
    v_company_id
  )
  RETURNING id INTO v_log_id;

  RETURN v_log_id;
END;
$$;

-- 2. Триггер-функция смет с передачей company_id
CREATE OR REPLACE FUNCTION log_estimate_changes()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM create_audit_log(
      'create', 'estimate', NEW.id, NEW.event_name,
      NULL, to_jsonb(NEW), NEW.company_id
    );
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM create_audit_log(
      'update', 'estimate', NEW.id, NEW.event_name,
      to_jsonb(OLD), to_jsonb(NEW), NEW.company_id
    );
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM create_audit_log(
      'delete', 'estimate', OLD.id, OLD.event_name,
      to_jsonb(OLD), NULL, OLD.company_id
    );
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

-- 3. Пересоздаём триггер (на случай если был удалён/отключён)
DROP TRIGGER IF EXISTS estimate_audit_trigger ON estimates;
CREATE TRIGGER estimate_audit_trigger
  AFTER INSERT OR UPDATE OR DELETE ON estimates
  FOR EACH ROW
  EXECUTE FUNCTION log_estimate_changes();

ALTER TABLE estimates ENABLE TRIGGER estimate_audit_trigger;

-- 4. Дозаполняем company_id у потерянных записей аудита смет
UPDATE audit_logs al
SET company_id = e.company_id
FROM estimates e
WHERE al.entity_type = 'estimate'
  AND al.entity_id = e.id
  AND al.company_id IS NULL
  AND e.company_id IS NOT NULL;
