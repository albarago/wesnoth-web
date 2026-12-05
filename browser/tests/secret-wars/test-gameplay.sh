#!/bin/sh
set -eu
stage=$(mktemp -d "${SECRET_WARS_TEST_TMPDIR:-/tmp}/secret-tests.XXXXXX")
trap 'rm -rf "$stage"' EXIT
source_dir=${1:?Pass the path to the installed Secret_Wars add-on directory}
engine=${WESNOTH:-wesnoth}
mkdir -p "$stage/data/add-ons"
cp -R "$source_dir" "$stage/data/add-ons/"
scen="$stage/data/add-ons/Secret_Wars/SW.scenario.cfg"
sed '/^\[\/multiplayer\]$/d' "$scen" > "$scen.tmp"
mv "$scen.tmp" "$scen"
cat >> "$scen" <<'WML'
[event]
    name=start
    [lua]
        code=<<
local action = wesnoth.wml_actions
local function enemy_count()
    return #wesnoth.units.find_on_map({ side=7, canrecruit=false })
end
local function clear_enemies()
    wesnoth.wml_actions.kill({ side=7, canrecruit=false, animate=false, fire_event=false })
end
local turns={2,4,5,8,11,13,14,17,20,24,26,28,31,34,37,39,42,44,46,48,49,51,53,54,55,56,57,58}
local n=0
for _,turn in ipairs(turns) do
    clear_enemies()
    wesnoth.game_events.fire('turn '..turn)
    local count=enemy_count()
    if turn == 2 then assert(count == 18, 'expected 18 units on turn 2, got '..count) end
    if turn == 55 then assert(count == 36, 'expected 36 units on turn 55, got '..count) end
    if turn == 58 then assert(count > 0, 'final wave failed to spawn') end
    wesnoth.log('warn', 'Secret Wars wave '..turn..': '..count)
    n=n+1
end
wesnoth.log('warn', 'SECRET_WARS_WAVES_PASS '..n)
        >>
    [/lua]
[/event]
[event]
    name=side 1 turn 1
    [lua]
        code=<<
local action = wesnoth.wml_actions
local hero = wesnoth.units.find_on_map({side=1, canrecruit=true})[1]
local starting_gold = wesnoth.sides[1].gold
local damage = hero.attacks[1].damage
local choices = {'Training Grounds', 'Strength Training', 'Leave.', 'Leave.'}
local old_message = action.message
action.message = function(cfg)
    for option in wml.child_range(cfg, 'option') do
        local label = tostring(option.label)
        if choices[1] and label:sub(1,#choices[1]) == choices[1] then
            table.remove(choices,1)
            for cmd in wml.child_range(option,'command') do action.command(cmd) end
            return
        end
    end
    error('unexpected shop message: '..tostring(cfg.message))
end
hero:to_map(14,15)
wesnoth.game_events.fire('moveto',14,15)
action.message=old_message
assert(#choices==0, 'shop did not offer the expected choices')
assert(wesnoth.sides[1].gold==starting_gold-100, 'training did not charge 100 gold')
assert(hero.attacks[1].damage==damage+1, 'training did not increase melee damage')
wesnoth.log('warn', 'SECRET_WARS_SHOP_PASS')
for side=1,6 do
    local dying=wesnoth.units.find_on_map({side=side,canrecruit=true})[1]
    dying.hitpoints=0
    wesnoth.game_events.fire('last breath',dying.x,dying.y)
    local alive=wesnoth.units.find_on_map({side=side,canrecruit=true})[1]
    assert(alive and alive.hitpoints==math.floor(alive.max_hitpoints/2), 'hero did not recover on side '..side)
    assert(wesnoth.sides[side].gold==0, 'gold survived the respawn on side '..side)
    wesnoth.log('warn', 'SECRET_WARS_REVIVE_PASS '..side..' '..alive.x..','..alive.y)
end
        >>
    [/lua]
    [endlevel]
        result=victory
        linger_mode=no
        carryover_report=no
        save=no
    [/endlevel]
[/event]
[/multiplayer]
WML
"$engine" --userdata-dir="$stage" --nocache --nosound --nogui --multiplayer --scenario=SW --era=SecretWars_era --turns=1 --controller=1:ai --controller=2:ai --controller=3:ai --controller=4:ai --controller=5:ai --controller=6:ai --exit-at-end > "$stage/test.log" 2>&1 || { cat "$stage/test.log"; exit 1; }
cat "$stage/test.log"
grep -q "SECRET_WARS_WAVES_PASS 28" "$stage/test.log"
grep -q "SECRET_WARS_SHOP_PASS" "$stage/test.log"
[ "$(grep -c "SECRET_WARS_REVIVE_PASS" "$stage/test.log")" -eq 6 ]
! grep -q "error scripting" "$stage/test.log"
