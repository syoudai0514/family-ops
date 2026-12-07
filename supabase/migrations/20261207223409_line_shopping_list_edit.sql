-- One LINE event, one receipt, one transaction. Reuse canonical item commands
-- so taking a name off the list never writes a purchase or changes an order.
create function public.server_tx_edit_line_shopping_list(
  p_actor_id uuid, p_operation_id uuid, p_add text[], p_remove text[]
) returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  actor jsonb;
  household uuid;
  actor_ref uuid;
  claim jsonb;
  receipt uuid;
  phrase text;
  label text;
  names text[];
  matches jsonb;
  targets jsonb := '[]';
  target jsonb;
  removed text[] := '{}';
  added text[] := '{}';
  unresolved text[] := '{}';
  ordinal integer := 0;
  result jsonb;
begin
  if p_actor_id is null or p_operation_id is null or p_add is null or p_remove is null
    or cardinality(p_add) > 10 or cardinality(p_remove) not between 1 and 10
    or exists(select 1 from unnest(p_add || p_remove) value where value is null or char_length(btrim(value)) not between 1 and 120) then
    raise exception 'INVALID_INPUT';
  end if;
  actor := private.fn_require_production_actor_context_v1(p_actor_id);
  household := (actor->>'household_id')::uuid;
  actor_ref := (actor->>'actor_ref_id')::uuid;
  claim := private.fn_claim_canonical_operation_v1(household,p_actor_id,actor_ref,null,
    p_operation_id,'shopping.line_list_edit',private.fn_canonical_request_hash_v1(jsonb_build_object('add',p_add,'remove',p_remove)));
  if claim->>'disposition'='replay' then return claim->'result_payload'; end if;
  receipt := (claim->>'receipt_id')::uuid;
  perform pg_advisory_xact_lock(hashtextextended('line-shopping-list:' || household::text,0));

  foreach phrase in array p_remove loop
    -- A complete stored name takes precedence over splitting on と or punctuation.
    if exists (select 1 from public.shopping_items s where s.household_id=household
      and s.test_context_id is null and s.status in ('wanted','assigned','ordered')
      and lower(regexp_replace(normalize(s.title,NFKC),'[[:space:]]','','g')) = lower(regexp_replace(normalize(phrase,NFKC),'[[:space:]]','','g'))) then
      names := array[phrase];
    else
      names := regexp_split_to_array(phrase,'[、,・]|と');
    end if;
    foreach label in array names loop
      select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'title',s.title,'revision',s.revision)),'[]') into matches
      from public.shopping_items s where s.household_id=household and s.test_context_id is null
        and s.status in ('wanted','assigned')
        and lower(regexp_replace(normalize(s.title,NFKC),'[[:space:]]','','g')) = lower(regexp_replace(normalize(label,NFKC),'[[:space:]]','','g'));
      if jsonb_array_length(matches)<>1 then
        unresolved := array_append(unresolved,coalesce(nullif(btrim(label),''),phrase));
      elsif not targets @> jsonb_build_array(matches->0) then
        targets := targets || matches;
        removed := array_append(removed,matches->0->>'title');
      end if;
    end loop;
  end loop;

  if cardinality(unresolved)>0 then
    result := jsonb_build_object('status','needs_item','unresolved',unresolved);
  else
    for target in select value from jsonb_array_elements(targets) order by value->>'id' loop
      perform private.fn_command_cancel_shopping_item_v1(household,p_actor_id,actor_ref,null,
        (target->>'id')::uuid,(target->>'revision')::bigint,md5(p_operation_id::text || ':remove:' || (target->>'id'))::uuid,'line');
    end loop;
    foreach label in array p_add loop
      ordinal := ordinal + 1;
      perform private.fn_command_create_shopping_item_v1(household,p_actor_id,actor_ref,null,
        btrim(label),'undecided','unassigned',null,'avoid_duplicate',null,null,md5(p_operation_id::text || ':add:' || ordinal)::uuid,'line');
      added := array_append(added,btrim(label));
    end loop;
    result := jsonb_build_object('status','updated','added',added,'removed',removed);
  end if;
  perform private.fn_complete_canonical_operation_v1(receipt,'shopping_list_edit',null,result);
  return result;
end;
$$;
revoke all on function public.server_tx_edit_line_shopping_list(uuid,uuid,text[],text[]) from public,anon,authenticated;
grant execute on function public.server_tx_edit_line_shopping_list(uuid,uuid,text[],text[]) to service_role;
