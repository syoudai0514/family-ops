-- Keep an explicitly requested LINE transport schedule separate from the
-- general schedule, which includes unrelated household work and calendars.
create function public.server_read_line_transport_schedule(
  p_actor_id uuid, p_start_date date, p_end_date date, p_leg text
) returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  household uuid;
  result jsonb;
begin
  if p_actor_id is null or p_start_date is null or p_end_date is null
    or p_end_date - p_start_date not between 0 and 6
    or p_leg is null or p_leg not in ('pickup', 'dropoff', 'both') then
    raise exception 'INVALID_INPUT';
  end if;
  select household_id into household from public.household_members
  where user_id = p_actor_id and member_role = 'adult';
  if household is null then raise exception 'NOT_HOUSEHOLD_MEMBER'; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'date', t.scheduled_date,
    'due_at', t.due_at,
    'leg', transport.leg,
    'assignee', case when private.fn_task_assignment_consent_v1(household, t.planned_assignee_id, t.id)
      then case m.family_role when 'papa' then 'パパ' when 'mama' then 'ママ' else '家族' end
      else '担当未確認' end
  ) order by t.scheduled_date, t.due_at nulls last, transport.leg, t.id), '[]'::jsonb)
  into result
  from public.task_instances t
  left join public.task_definitions d on d.household_id = t.household_id and d.id = t.task_definition_id
  left join public.household_members m on m.household_id = t.household_id and m.user_id = t.planned_assignee_id
  cross join lateral (
    select case when d.code in ('pickup', 'dropoff') then d.code
      when t.task_kind = 'transport' and t.category in ('pickup', 'dropoff') then t.category end as leg
  ) transport
  where t.household_id = household
    and t.test_context_id is null
    and t.scheduled_date between p_start_date and p_end_date
    and t.status in ('todo', 'in_progress', 'completed')
    and transport.leg is not null
    and (p_leg = 'both' or transport.leg = p_leg);
  return result;
end;
$$;
revoke all on function public.server_read_line_transport_schedule(uuid,date,date,text) from public,anon,authenticated;
grant execute on function public.server_read_line_transport_schedule(uuid,date,date,text) to service_role;
