-- Function-only migration. Never delete protected data or change cleanup schedules.
begin;
set local lock_timeout='5s';
set local statement_timeout='15s';
do $migration$
declare definition text; anchor text := '    if v_job.status not in (''receiving'',''failed'')';
begin
    select pg_get_functiondef('public.daf_abort_log_import(uuid)'::regprocedure) into definition;
    if position('if v_job.status=''superseded'' then' in definition)>0 then return; end if;
    if position(anchor in definition)=0 or position('此上傳工作已有正式或歷史資料，拒絕清除' in definition)=0 then
        raise exception 'Unexpected abort definition; no changes applied';
    end if;
    definition := replace(definition,anchor,
        '    -- A superseded job is completed history, not failed staging. Retire only the client ticket.'||chr(10)||
        '    if v_job.status=''superseded'' then'||chr(10)||
        '        return jsonb_build_object(''retired'',true,''preserved'',true,''status'',''superseded'');'||chr(10)||
        '    end if;'||chr(10)||anchor);
    execute definition;
end;
$migration$;
notify pgrst,'reload schema';
commit;
