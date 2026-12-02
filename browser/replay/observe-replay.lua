-- Observe Wesnoth's stock replay controller, writing a checkpoint after its last turn starts.
return function()
    local samples = 0
    local last_reported_turn = 0
    while true do
        local _, context, info = coroutine.yield()
        if info.name == "Game" and info.turn and context.save_game then
            local turn = info.turn().turn
            if turn ~= last_reported_turn then
                std_print("WESNOTH_COMPAT_TURN " .. turn)
                last_reported_turn = turn
            end
            if turn == 18 and samples < 6 then
                if samples == 4 then
                    context.save_game({filename = "compat-replayed-state"})
                elseif samples == 5 then
                    std_print("WESNOTH_COMPAT_SAVED")
                end
                samples = samples + 1
            end
        end
    end
end
