-- 成品按袋身色与提手色分库。空串沿用同色库位，不改原编号、库存、流水或历史订单。
-- 与 shared/factoryStandardColors.js 及 finishedHandleKey 同步，回归逐色核对。
CREATE OR REPLACE FUNCTION erp_goods_color_name(raw_color text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE name
    WHEN '白' THEN '白色'
    WHEN '本白' THEN '白色'
    WHEN '日白' THEN '白色'
    WHEN '曰白' THEN '白色'
    WHEN '口白' THEN '白色'
    WHEN '红' THEN '红色'
    WHEN '大红' THEN '红色'
    WHEN '大红色' THEN '红色'
    WHEN '黑' THEN '黑色'
    WHEN '米白色' THEN '米白'
    WHEN '米色' THEN '米白'
    WHEN '宝兰' THEN '宝蓝'
    WHEN '宝蓝色' THEN '宝蓝'
    WHEN '天兰' THEN '天蓝'
    WHEN '天蓝色' THEN '天蓝'
    WHEN '桔色' THEN '橘色'
    WHEN '桔红' THEN '橘色'
    WHEN '橘红' THEN '橘色'
    WHEN '焦糖色' THEN '焦糖'
    ELSE name END
  FROM (SELECT regexp_replace(normalize(coalesce(raw_color, ''), NFKC), '[[:space:]·•]+', '', 'g') AS name) AS normalized
$$;

CREATE OR REPLACE FUNCTION erp_goods_handle_key(bag text, handle text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN btrim(coalesce(handle, '')) IN ('','同色','同色提','袋身同色','同袋色') THEN ''
    WHEN color NOT IN ('红色','黑色','白色','墨绿','米白','宝蓝','黄色','灰色','紫色','亮绿','咖色','天蓝','果绿','橘色','海蓝','玫红','草绿','抹茶绿','牛仔蓝','珊瑚粉','安哥拉红','卡其','香芋紫','橄榄绿','雾霾蓝','冰梅','小鸡黄','湖蓝','焦糖','粉色','酒红','芋泥紫','荧光绿','豆绿','酱黄') THEN NULL
    WHEN color = erp_goods_color_name(bag) THEN ''
    ELSE color END
  FROM (SELECT erp_goods_color_name(handle) AS color) AS normalized
$$;

ALTER TABLE inventory_items
  ADD COLUMN IF NOT EXISTS handle_color TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS handle_color_review_required BOOLEAN NOT NULL DEFAULT false;

-- 旧版唯一约束由 PostgreSQL 自动命名，不能依赖截断后的名字。
DO $migration$
DECLARE previous_name text;
BEGIN
  SELECT conname INTO previous_name FROM pg_constraint
    WHERE conrelid = 'inventory_items'::regclass AND contype = 'u'
    AND pg_get_constraintdef(oid) = 'UNIQUE (size, standard_color_id, handle_type, style, zone, inventory_state)';
  IF previous_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE inventory_items DROP CONSTRAINT %I', previous_name);
  END IF;
END
$migration$;
CREATE UNIQUE INDEX IF NOT EXISTS inventory_items_handle_color_unique
  ON inventory_items(size, standard_color_id, handle_type, handle_color, style, zone, inventory_state);

-- 有异色提报工或占用证据时，旧库位可能已混色。只标记有余额的风险库位，留给实物盘点，
-- 不把旧库存改成某个推测的颜色，也不改变账面数量、历史凭证或原可信度。
WITH previous_lines AS (
  SELECT inventory_item_id, order_line_id FROM inventory_reservations
  UNION
  SELECT entry.inventory_item_id, report.order_line_id FROM inventory_ledger_entries entry
    JOIN workshop_reports report ON report.id = entry.source_id
    WHERE entry.source_type IN ('production_report','production_report_reservation')
)
UPDATE inventory_items item SET handle_color_review_required = true
WHERE item.handle_color = '' AND NOT item.handle_color_review_required
  AND (item.on_hand_qty > 0 OR item.reserved_qty > 0 OR item.waiting_pickup_locked_qty > 0 OR item.pending_handling_qty > 0)
  AND EXISTS (SELECT 1 FROM previous_lines p JOIN order_lines line ON line.id = p.order_line_id
    WHERE p.inventory_item_id = item.id AND erp_goods_handle_key(line.bag_color, line.handle_color) IS DISTINCT FROM '');
