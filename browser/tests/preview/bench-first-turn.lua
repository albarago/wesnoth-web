-- Read-only observer inside the stock application-plugin context. The benchmark
-- starts Isar directly with side 1 local/human, keeping network matchmaking out.
return function()
    local previous = ""
    while true do
        local _, context, info = coroutine.yield()
        if info.name ~= previous then
            std_print("WESNOTH_BENCH_CONTEXT " .. info.name)
            previous = info.name
        end
        if info.name == "Game" and info.turn and info.turn().turn == 1 and context.save_game then
            std_print("WESNOTH_BENCH_HUMAN_TURN_ONE")
            return
        end
    end
end
