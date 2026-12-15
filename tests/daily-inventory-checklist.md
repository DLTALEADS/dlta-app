# Daily inventory: manual front-end checklist

Run after deploying the new Code.gs (paste, save, run `setup`, New version) and
publishing index.html. Use a phone, logged in as an agent. Tick each line.

## Declaring
- [ ] With no inventory today, the list shows "No daily inventory set for today" with a Plan today button.
- [ ] Plan today: tapping a card picks it (green border, "✓ 1", "✓ 2" in tap order) instead of opening it. Tapping again unpicks.
- [ ] The counter shows "n of 23". A 24th pick shows "Up to 23 leads a day." and is not added.
- [ ] Zip chips, tabs and search still filter while picking. "Add all shown" adds the list as shown (up to 23).
- [ ] Type a start address, then pick another lead: the address is still there.
- [ ] Save with a start address: toast "Saved in driving order."; banner shows lead count, miles and drive time; cards show "Today #1", "Today #2"...
- [ ] Save with no start address: toast "Saved."; banner says "in the order picked".
- [ ] Bad start address (e.g. "zzzz"): toast "Saved in the order picked. Could not get a route."
- [ ] Cancel leaves the old inventory (or none) as it was.
- [ ] The daily_inventory tab in the Sheet has one row per lead with today's date, the agent and the position.

## Next lead
- [ ] Start opens Today #1 (or the first untouched one). The header reads "Today 1 of n".
- [ ] Next, Prev and the big "Next lead (today 2 of n)" button follow the Today # order, not the list order, whatever filter or tab is on.
- [ ] Next is disabled on the last inventory lead.
- [ ] Open a lead that is not in the inventory: header reads "x of y" and Next follows the list as before.
- [ ] Clear today's inventory: Next follows the list again.

## Persistence and other cases
- [ ] Reload the page (or let iOS reload it after a call): the inventory, the open lead and the filters all come back (filters through the existing dlta_view_ key, unchanged).
- [ ] Log out and in again: the inventory is still there. dlta_session is unchanged by any of this.
- [ ] Switch to the other lead source: banner reads "Today's inventory is on LandVoice" with Switch.
- [ ] Change: picking starts with today's leads already picked and the saved start address filled in.
- [ ] An admin assigns one of the agent's inventory leads to someone else: after reload the banner shows "1 no longer yours" and Next skips it.
- [ ] Next day: the banner shows no inventory (yesterday's rows stay in the tab).
- [ ] Two agents on the same day each see only their own inventory.
