// Glowsmith — holiday & observance color sets (catalog data).
//
// Works both ways, no build step:
//   classic page:  <script src="js/colorsets/holidays.js"></script>   → globalThis.WLED_COLORSETS.holidays
//   ES module:     import "./colorsets/holidays.js"  (or use ./colorsets/index.js, which re-exports it)
//
// Entry: { id, name, date: "MM-DD" | null, when, region, tags: [...], usDefault?: true, sets: { name: [hex...] } }
//   id         stable slug, saved in settings.colorSets.holidays (never rename one)
//   date       typical day, only for calendar ordering (movable feasts use a usual date);
//              null = year-round
//   when       how people would say when it is
//   region     the group it is listed under in the "Tradition" view
//   usDefault  preselected for a new install (the common US decorating holidays)
//
// Colors are tuned for LEDs: no black (dark LEDs are just off: use Quick fill's gaps),
// saturated, and dark print colors pushed brighter. The sets that were built into the
// studio before the catalog keep their exact colors.
(function (g) {
  "use strict";
  const C = g.WLED_COLORSETS || (g.WLED_COLORSETS = {});
  const RWB = ["#ff0000", "#ffffff", "#0030ff"];
  const PAN_AFRICAN = ["#ff0000", "#00c000", "#ffb000"];
  const HARVEST = ["#ff6000", "#ffa000", "#b00020", "#ffd060"];

  C.holidays = [
    // ---- year-round ----
    { id: "church-year", name: "Church year (liturgical colors)", date: null, when: "Year-round", region: "Christian", tags: ["Christian"], sets: {
      "All seasons": ["#6000c0", "#ffffff", "#c00020", "#00a020", "#ff60a0"],
      "Ordinary Time": ["#00a020", "#60ff40"],
    } },

    // ---- January ----
    { id: "new-years", name: "New Year's", date: "01-01", when: "Dec 31 – Jan 1", region: "Worldwide", tags: ["US", "Worldwide"], usDefault: true, sets: {
      "Gold & silver": ["#ffb000", "#c8dcff"],
      "Midnight": ["#0010a0", "#ffb000", "#ffffff"],
      "Champagne": ["#ffc040", "#ffe0a0", "#ffffff"],
      "Neon party": ["#ff00c0", "#00e0ff", "#ffc000"],
    } },
    { id: "epiphany", name: "Epiphany", date: "01-06", when: "Jan 6", region: "Christian", tags: ["Christian"], sets: {
      "Star of Bethlehem": ["#ffc040", "#ffffff"],
      "Three Kings": ["#ffb000", "#8000c0", "#c00020"],
    } },
    { id: "orthodox-christmas", name: "Orthodox Christmas", date: "01-07", when: "Jan 7", region: "Christian", tags: ["Christian", "Orthodox"], sets: {
      "Gold & crimson": ["#ffc040", "#c00020", "#ffffff"],
      "Icon gold": ["#ffb000", "#0030c0"],
    } },
    { id: "mlk-day", name: "Martin Luther King Jr. Day", date: "01-19", when: "3rd Monday in January", region: "United States", tags: ["US"], sets: {
      "Peace & unity": ["#ffffff", "#4080ff"],
      "Freedom": PAN_AFRICAN,
      "Dream": ["#6000c0", "#ffffff", "#ffc040"],
    } },
    { id: "australia-day", name: "Australia Day", date: "01-26", when: "Jan 26", region: "Australia & New Zealand", tags: ["Australia"], sets: {
      "Green & gold": ["#00a020", "#ffc000"],
      "Southern Cross": ["#0030ff", "#ffffff", "#ff0000"],
    } },
    { id: "lunar-new-year", name: "Lunar New Year", date: "02-06", when: "Late Jan – Feb", region: "East Asian", tags: ["Chinese", "Korean", "Vietnamese", "Asian"], sets: {
      "Red & gold": ["#ff0000", "#ffb000"],
      "Lanterns": ["#ff0000", "#ff6000", "#ffc000"],
      "Lucky envelopes": ["#ff0000", "#ffb000", "#ff2080"],
    } },

    // ---- February ----
    { id: "groundhog-day", name: "Groundhog Day", date: "02-02", when: "Feb 2", region: "United States", tags: ["US", "Canada"], sets: {
      "Early spring": ["#ffe000", "#80ff40"],
      "Six more weeks": ["#ffffff", "#80c0ff"],
    } },
    { id: "black-history-month", name: "Black History Month", date: "02-03", when: "February (US, Canada) · October (UK)", region: "United States", tags: ["US", "Canada", "UK"], sets: {
      "Red, gold & green": PAN_AFRICAN,
      "Red & green": ["#ff0000", "#00c000"],
    } },
    { id: "waitangi-day", name: "Waitangi Day", date: "02-06", when: "Feb 6", region: "Australia & New Zealand", tags: ["New Zealand"], sets: {
      "Southern Cross": ["#0030ff", "#ff0000", "#ffffff"],
      "Silver fern": ["#ffffff", "#00a020"],
    } },
    { id: "valentines", name: "Valentine's Day", date: "02-14", when: "Feb 14", region: "Worldwide", tags: ["US", "Worldwide"], usDefault: true, sets: {
      "Red & pink": ["#ff0000", "#ff2080"],
      "Candy hearts": ["#ff60a0", "#ff0000", "#ffffff", "#c080ff"],
      "Roses": ["#b00000", "#ff2050", "#ff90a0"],
    } },
    { id: "presidents-day", name: "Presidents' Day", date: "02-16", when: "3rd Monday in February", region: "United States", tags: ["US"], sets: {
      "Red, white & blue": RWB,
      "Stars": ["#0030ff", "#ffffff"],
    } },
    { id: "mardi-gras", name: "Mardi Gras", date: "02-17", when: "Feb – Mar (before Lent)", region: "Christian", tags: ["US", "Christian", "Carnival"], sets: {
      "Purple, gold & green": ["#8000ff", "#ffb000", "#00c000"],
      "Carnival": ["#8000ff", "#ffb000", "#00c000", "#ff00a0"],
    } },
    { id: "ramadan", name: "Ramadan", date: "02-18", when: "A lunar month (moves ~11 days earlier each year)", region: "Muslim", tags: ["Muslim"], sets: {
      "Lanterns": ["#ffb000", "#6000c0", "#00a0a0"],
      "Night sky": ["#0020a0", "#ffc040"],
      "Crescent": ["#ffc040", "#ffffff"],
    } },
    { id: "lent", name: "Lent & Ash Wednesday", date: "02-19", when: "Feb – Mar (40 days before Easter)", region: "Christian", tags: ["Christian"], sets: {
      "Lenten purple": ["#6000c0", "#a060ff"],
      "Ashes": ["#6000c0", "#806080"],
    } },

    // ---- March ----
    { id: "st-davids-day", name: "St. David's Day", date: "03-01", when: "Mar 1", region: "UK & Ireland", tags: ["UK", "Welsh"], sets: {
      "Daffodils": ["#ffe000", "#00c000"],
      "Red dragon": ["#ff0000", "#00c000", "#ffffff"],
    } },
    { id: "holi", name: "Holi", date: "03-04", when: "Feb – Mar (full moon of Phalguna)", region: "Hindu, Sikh & Buddhist", tags: ["Hindu", "India"], sets: {
      "Colors of Holi": ["#ff0080", "#ffe000", "#00c0ff", "#00ff40", "#ff6000", "#a000ff"],
      "Pink & yellow": ["#ff0080", "#ffe000"],
      "Gulal": ["#ff0080", "#a000ff", "#00c0ff"],
    } },
    { id: "eid-al-fitr", name: "Eid al-Fitr", date: "03-20", when: "End of Ramadan (moves ~11 days earlier each year)", region: "Muslim", tags: ["Muslim"], sets: {
      "Crescent & star": ["#00c060", "#ffc040", "#ffffff"],
      "Lantern gold": ["#ffb000", "#ffe0a0"],
      "Festive": ["#00c060", "#6000c0", "#ffb000"],
    } },
    { id: "st-patricks", name: "St. Patrick's Day", date: "03-17", when: "Mar 17", region: "UK & Ireland", tags: ["US", "Irish", "Christian"], usDefault: true, sets: {
      "Shamrock": ["#00c000", "#80ff40"],
      "Irish flag": ["#00c000", "#ffffff", "#ff6000"],
      "Pot of gold": ["#00c000", "#ffb000"],
    } },
    { id: "nowruz", name: "Nowruz (Persian New Year)", date: "03-20", when: "Mar 20–21 (spring equinox)", region: "Middle East & Central Asia", tags: ["Persian", "Kurdish", "Central Asian"], sets: {
      "Haft-sin": ["#00c000", "#ffffff", "#ff0000"],
      "Spring blossoms": ["#00c000", "#ff60a0", "#ffe000"],
    } },
    { id: "spring", name: "Spring", date: "03-21", when: "Mar – May", region: "Seasons & causes", tags: ["Season"], sets: {
      "Blossoms": ["#ff9ad5", "#ffffff", "#a0ffc8"],
      "Tulips": ["#ff0040", "#ffe000", "#ff60a0", "#00c000"],
    } },
    { id: "palm-sunday", name: "Palm Sunday", date: "03-29", when: "Sunday before Easter", region: "Christian", tags: ["Christian"], sets: {
      "Palms": ["#00a020", "#60ff40"],
      "Palms & red": ["#00a020", "#c00020"],
    } },
    { id: "passover", name: "Passover", date: "04-01", when: "Mar – Apr (15 Nisan, 8 days)", region: "Jewish", tags: ["Jewish"], sets: {
      "Blue & white": ["#0040ff", "#ffffff"],
      "Seder spring": ["#ffffff", "#ffc040", "#00a020"],
    } },
    { id: "holy-week", name: "Holy Week & Good Friday", date: "04-03", when: "The week before Easter", region: "Christian", tags: ["Christian"], sets: {
      "Passion red": ["#a00010", "#ff0000"],
      "Good Friday": ["#a00010", "#5000a0"],
    } },
    { id: "easter", name: "Easter", date: "04-05", when: "Mar 22 – Apr 25 (Sunday)", region: "Christian", tags: ["US", "Christian", "Worldwide"], usDefault: true, sets: {
      "Pastel eggs": ["#ff9ad5", "#fff080", "#c8a0ff", "#a0ffc8", "#90d0ff"],
      "Spring": ["#c8a0ff", "#fff080", "#a0ffc8"],
      "Chicks & bunnies": ["#ffe000", "#ffffff", "#ff9ad5"],
      "He is risen: white & gold": ["#ffffff", "#ffc040"],
      "Easter sunrise": ["#ff6000", "#ffb000", "#ffffff", "#80c0ff"],
      "Lilies": ["#ffffff", "#fff0a0", "#40c040"],
    } },

    // ---- April ----
    { id: "vaisakhi", name: "Vaisakhi", date: "04-14", when: "Apr 13–14", region: "Hindu, Sikh & Buddhist", tags: ["Sikh", "Hindu", "India"], sets: {
      "Kesari & blue": ["#ff8000", "#0040ff"],
      "Harvest gold": ["#ffb000", "#ff8000", "#00c000"],
    } },
    { id: "earth-day", name: "Earth Day", date: "04-22", when: "Apr 22", region: "Seasons & causes", tags: ["Worldwide", "Cause"], sets: {
      "Earth": ["#00a000", "#0060ff", "#40ff20"],
      "Leaves": ["#00c000", "#80ff00", "#ffe000"],
    } },
    { id: "st-georges-day", name: "St. George's Day", date: "04-23", when: "Apr 23", region: "UK & Ireland", tags: ["UK", "English"], sets: {
      "St. George's cross": ["#ff0000", "#ffffff"],
    } },
    { id: "anzac-day", name: "Anzac Day", date: "04-25", when: "Apr 25", region: "Australia & New Zealand", tags: ["Australia", "New Zealand"], sets: {
      "Poppies": ["#ff0000", "#00a020"],
      "Dawn service": ["#ff6000", "#ffb000", "#ffffff"],
    } },
    { id: "kings-day", name: "King's Day (Koningsdag)", date: "04-27", when: "Apr 27", region: "Europe", tags: ["Netherlands"], sets: {
      "Oranje": ["#ff6000", "#ffffff"],
      "Dutch flag": ["#ff0000", "#ffffff", "#0030ff", "#ff6000"],
    } },

    // ---- May ----
    { id: "cinco-de-mayo", name: "Cinco de Mayo", date: "05-05", when: "May 5", region: "Latin America", tags: ["US", "Mexican"], sets: {
      "Verde, blanco y rojo": ["#00a040", "#ffffff", "#ff0000"],
      "Fiesta": ["#ff0080", "#ffe000", "#00c0ff", "#ff6000", "#00c040"],
    } },
    { id: "mothers-day", name: "Mother's Day", date: "05-10", when: "2nd Sunday in May (US)", region: "United States", tags: ["US", "Canada", "Australia"], sets: {
      "Pink & lavender": ["#ff60a0", "#c080ff", "#ffffff"],
      "Bouquet": ["#ff2080", "#ffe000", "#c080ff", "#80ff80"],
    } },
    { id: "vesak", name: "Vesak (Buddha Day)", date: "05-12", when: "April – May (full moon)", region: "Hindu, Sikh & Buddhist", tags: ["Buddhist"], sets: {
      "Buddhist flag": ["#0040ff", "#ffd000", "#ff0000", "#ffffff", "#ff8000"],
      "Lanterns": ["#ffd000", "#ff8000"],
    } },
    { id: "ascension", name: "Ascension", date: "05-14", when: "40 days after Easter", region: "Christian", tags: ["Christian"], sets: {
      "Heavenward": ["#ffffff", "#80c0ff", "#ffc040"],
    } },
    { id: "victoria-day", name: "Victoria Day", date: "05-18", when: "Monday before May 25", region: "Canada", tags: ["Canada"], sets: {
      "Red & white": ["#ff0000", "#ffffff"],
      "Royal": ["#6000c0", "#ffc040"],
    } },
    { id: "pentecost", name: "Pentecost", date: "05-24", when: "50 days after Easter", region: "Christian", tags: ["Christian"], sets: {
      "Tongues of fire": ["#ff0000", "#ff6000", "#ffb000"],
      "Spirit": ["#ff0000", "#ffffff"],
    } },
    { id: "memorial-day", name: "Memorial Day", date: "05-25", when: "Last Monday in May", region: "United States", tags: ["US"], usDefault: true, sets: {
      "Red, white & blue": RWB,
      "Poppies": ["#ff0000", "#00a020"],
      "Honor": ["#ffffff", "#0030ff"],
    } },
    { id: "eid-al-adha", name: "Eid al-Adha", date: "05-27", when: "10 Dhu al-Hijjah (moves ~11 days earlier each year)", region: "Muslim", tags: ["Muslim"], sets: {
      "Green & gold": ["#00c060", "#ffc040"],
      "Gold & white": ["#ffb000", "#ffffff"],
    } },
    { id: "trinity-sunday", name: "Trinity Sunday", date: "05-31", when: "Sunday after Pentecost", region: "Christian", tags: ["Christian"], sets: {
      "Trinity": ["#ffffff", "#ffc040", "#00a020"],
    } },

    // ---- June ----
    { id: "midsummer", name: "Midsummer", date: "06-20", when: "Jun 19–25", region: "Europe", tags: ["Swedish", "Nordic"], sets: {
      "Blue & yellow": ["#0060ff", "#ffd000"],
      "Wildflowers": ["#ffe000", "#ffffff", "#0060ff", "#ff60a0"],
    } },
    { id: "summer", name: "Summer", date: "06-21", when: "Jun – Aug", region: "Seasons & causes", tags: ["Season"], sets: {
      "Beach": ["#ffe000", "#00c0ff", "#ff8000"],
      "Tropical": ["#ff2080", "#00ffc0", "#ffe000", "#ff6000"],
    } },
    { id: "fathers-day", name: "Father's Day", date: "06-21", when: "3rd Sunday in June (US)", region: "United States", tags: ["US", "Canada", "UK"], sets: {
      "Blues": ["#0040ff", "#60a0ff", "#ffffff"],
      "Grill master": ["#ff4000", "#ffb000"],
    } },

    // ---- July ----
    { id: "canada-day", name: "Canada Day", date: "07-01", when: "Jul 1", region: "Canada", tags: ["Canada"], sets: {
      "Red & white": ["#ff0000", "#ffffff"],
      "Maple leaf": ["#ff0000", "#ffffff", "#ff0000"],
    } },
    { id: "independence-day", name: "4th of July & patriotic", date: "07-04", when: "Jul 4", region: "United States", tags: ["US"], usDefault: true, sets: {
      "Red, white & blue": ["#ff0000", "#ffffff", "#0030ff"],
      "Fireworks": ["#ff0000", "#ffffff", "#0030ff", "#ffb000"],
      "Stars": ["#0030ff", "#ffffff"],
      "Stripes": ["#ff0000", "#ffffff"],
    } },
    { id: "bastille-day", name: "Bastille Day", date: "07-14", when: "Jul 14", region: "Europe", tags: ["French"], sets: {
      "Tricolore": ["#0040ff", "#ffffff", "#ff0000"],
    } },

    // ---- September ----
    { id: "labor-day", name: "Labor Day", date: "09-07", when: "1st Monday in September", region: "United States", tags: ["US", "Canada"], sets: {
      "Red, white & blue": RWB,
      "End of summer": ["#ff8000", "#ffe000", "#00c0ff"],
    } },
    { id: "patriot-day", name: "Patriot Day (9/11)", date: "09-11", when: "Sep 11", region: "United States", tags: ["US"], sets: {
      "Tribute in light": ["#ffffff", "#80c0ff"],
      "Remember": RWB,
    } },
    { id: "rosh-hashanah", name: "Rosh Hashanah", date: "09-12", when: "Sep – Oct (1 Tishrei)", region: "Jewish", tags: ["Jewish"], sets: {
      "Apples & honey": ["#ff0000", "#ffb000"],
      "Blue & white": ["#0040ff", "#ffffff"],
      "Sweet new year": ["#ff0000", "#ffb000", "#00c000"],
    } },
    { id: "mexican-independence", name: "Mexican Independence Day", date: "09-16", when: "Sep 15–16", region: "Latin America", tags: ["Mexican"], sets: {
      "Verde, blanco y rojo": ["#00a040", "#ffffff", "#ff0000"],
    } },
    { id: "oktoberfest", name: "Oktoberfest", date: "09-19", when: "Mid-Sep – early Oct", region: "Europe", tags: ["German"], sets: {
      "Bavarian blue & white": ["#40a0ff", "#ffffff"],
      "Beer garden": ["#ffb000", "#ffffff", "#40a0ff"],
    } },
    { id: "yom-kippur", name: "Yom Kippur", date: "09-21", when: "Sep – Oct (10 Tishrei)", region: "Jewish", tags: ["Jewish"], sets: {
      "White": ["#ffffff", "#c8dcff"],
    } },
    { id: "mid-autumn", name: "Mid-Autumn Festival", date: "09-25", when: "Sep – Oct (full moon)", region: "East Asian", tags: ["Chinese", "Korean", "Vietnamese", "Asian"], sets: {
      "Mooncake gold": ["#ffb000", "#ffe0a0"],
      "Lanterns": ["#ff0000", "#ff8000", "#ffc000"],
      "Moonlight": ["#ffe0a0", "#ffffff", "#80a0ff"],
    } },
    { id: "sukkot", name: "Sukkot", date: "09-26", when: "Sep – Oct (15 Tishrei, 7 days)", region: "Jewish", tags: ["Jewish"], sets: {
      "Harvest booth": ["#00a020", "#ffb000", "#ff6000"],
    } },
    { id: "autumn", name: "Autumn", date: "09-23", when: "Sep – Nov", region: "Seasons & causes", tags: ["Season"], sets: {
      "Autumn leaves": ["#ff2000", "#ff7000", "#ffc000"],
      "Harvest": HARVEST,
    } },

    // ---- October ----
    { id: "breast-cancer-awareness", name: "Breast Cancer Awareness", date: "10-01", when: "October", region: "Seasons & causes", tags: ["Cause"], sets: {
      "Pink ribbon": ["#ff60a0", "#ff2080", "#ffffff"],
    } },
    { id: "german-unity-day", name: "German Unity Day", date: "10-03", when: "Oct 3", region: "Europe", tags: ["German"], sets: {
      "Schwarz-Rot-Gold": ["#ff0000", "#ffc000"],
    } },
    { id: "canadian-thanksgiving", name: "Thanksgiving (Canada)", date: "10-12", when: "2nd Monday in October", region: "Canada", tags: ["Canada"], sets: {
      "Harvest": HARVEST,
      "Maple": ["#ff2000", "#ff7000", "#ffc000"],
    } },
    { id: "halloween", name: "Halloween", date: "10-31", when: "Oct 31", region: "Worldwide", tags: ["US", "Worldwide"], usDefault: true, sets: {
      "Pumpkin & purple": ["#ff5000", "#8000ff"],
      "Spooky": ["#ff5000", "#8000ff", "#20ff00"],
      "Candy corn": ["#ffd000", "#ff6000", "#ffffff"],
      "Haunted": ["#8000ff", "#20ff00"],
      "Blood moon": ["#ff0000", "#ff4000"],
      "Jack-o'-lantern": ["#ff5000", "#ffa000"],
    } },

    // ---- November ----
    { id: "all-saints", name: "All Saints' Day", date: "11-01", when: "Nov 1", region: "Christian", tags: ["Christian"], sets: {
      "Saints": ["#ffffff", "#ffc040"],
      "Saints & martyrs": ["#ffffff", "#ffc040", "#c00020"],
    } },
    { id: "dia-de-los-muertos", name: "Día de los Muertos", date: "11-02", when: "Nov 1–2", region: "Latin America", tags: ["Mexican", "US"], sets: {
      "Marigolds": ["#ff8000", "#ffb000"],
      "Papel picado": ["#ff0080", "#ff8000", "#8000ff", "#00c0ff", "#ffe000"],
      "Candles & marigolds": ["#ffb000", "#ff8000", "#a000ff"],
    } },
    { id: "guy-fawkes", name: "Guy Fawkes Night", date: "11-05", when: "Nov 5", region: "UK & Ireland", tags: ["UK"], sets: {
      "Bonfire": ["#ff2000", "#ff8000", "#ffc000"],
      "Fireworks": ["#ff0000", "#ffffff", "#0040ff", "#ffe000", "#00ff40"],
    } },
    { id: "diwali", name: "Diwali", date: "11-08", when: "Oct – Nov (new moon of Kartika)", region: "Hindu, Sikh & Buddhist", tags: ["Hindu", "Sikh", "Jain", "India"], sets: {
      "Diyas": ["#ffb000", "#ff6000", "#ffe080"],
      "Rangoli": ["#ff0080", "#ffb000", "#00c0c0", "#8000ff"],
      "Festival of lights": ["#ffb000", "#ff0080", "#ffffff"],
    } },
    { id: "veterans-day", name: "Veterans Day", date: "11-11", when: "Nov 11", region: "United States", tags: ["US"], sets: {
      "Operation Green Light": ["#00ff20", "#00c000"],
      "Red, white & blue": RWB,
    } },
    { id: "remembrance-day", name: "Remembrance Day", date: "11-11", when: "Nov 11", region: "UK & Ireland", tags: ["UK", "Canada", "Australia"], sets: {
      "Poppies": ["#ff0000", "#00a020"],
      "Poppy red": ["#ff0000", "#c00010"],
    } },
    { id: "thanksgiving", name: "Thanksgiving & autumn", date: "11-26", when: "4th Thursday in November", region: "United States", tags: ["US"], usDefault: true, sets: {
      "Harvest": HARVEST,
      "Autumn leaves": ["#ff2000", "#ff7000", "#ffc000"],
      "Cranberry & gold": ["#c00030", "#ffb000"],
    } },
    { id: "advent", name: "Advent", date: "11-29", when: "4 Sundays before Christmas", region: "Christian", tags: ["Christian"], sets: {
      "Advent candles": ["#6000c0", "#6000c0", "#ff60a0", "#6000c0"],
      "Advent blue": ["#0020a0", "#4080ff", "#ffffff"],
      "Waiting & hope": ["#6000c0", "#ff60a0", "#ffffff"],
    } },

    // ---- December ----
    { id: "hanukkah", name: "Hanukkah", date: "12-06", when: "Nov – Dec (25 Kislev, 8 nights)", region: "Jewish", tags: ["Jewish", "US"], sets: {
      "Blue & white": ["#0040ff", "#ffffff"],
      "Menorah": ["#0040ff", "#ffffff", "#ffc040"],
      "Silver & blue": ["#60a0ff", "#c8dcff"],
    } },
    { id: "st-nicholas", name: "St. Nicholas Day", date: "12-06", when: "Dec 6", region: "Christian", tags: ["Christian", "Europe"], sets: {
      "Bishop's red & gold": ["#c00020", "#ffc040", "#ffffff"],
    } },
    { id: "st-lucia", name: "St. Lucia Day", date: "12-13", when: "Dec 13", region: "Europe", tags: ["Swedish", "Nordic", "Christian"], sets: {
      "Candle crown": ["#ffffff", "#ffc040", "#c00020"],
    } },
    { id: "winter", name: "Winter", date: "12-21", when: "Dec – Feb", region: "Seasons & causes", tags: ["Season"], sets: {
      "Snow": ["#ffffff", "#c8e8ff"],
      "Frost": ["#ffffff", "#60c0ff", "#a000ff"],
    } },
    { id: "christmas", name: "Christmas", date: "12-25", when: "Dec 25", region: "Christian", tags: ["US", "Christian", "Worldwide"], usDefault: true, sets: {
      "Red & green": ["#ff0000", "#00ff20"],
      "Red, green & white": ["#ff0000", "#00ff20", "#ffffff"],
      "Classic C9 multicolor": ["#ff0000", "#00c000", "#0040ff", "#ff8000", "#ff00a0"],
      "Old-fashioned": ["#ff0000", "#00c000", "#ffb000", "#0040ff"],
      "Candy cane": ["#ff0000", "#ffffff"],
      "Icicles": ["#ffffff", "#a0d8ff", "#4080ff"],
      "Gold & red": ["#ffb000", "#ff0000"],
      "Evergreen & gold": ["#00a020", "#ffb000"],
      "Warm white & red": ["#ffb060", "#ff0000"],
      "Nativity": ["#ffc040", "#ffffff", "#0020a0"],
      "Silent night": ["#0020a0", "#ffffff", "#ffc040"],
    } },
    { id: "boxing-day", name: "Boxing Day", date: "12-26", when: "Dec 26", region: "UK & Ireland", tags: ["UK", "Canada", "Australia"], sets: {
      "Gift wrap": ["#ff0000", "#ffc040", "#00c000", "#ffffff"],
    } },
    { id: "kwanzaa", name: "Kwanzaa", date: "12-26", when: "Dec 26 – Jan 1", region: "United States", tags: ["US"], sets: {
      "Red & green": ["#ff0000", "#00c000"],
      "Seven candles": ["#ff0000", "#ff0000", "#ff0000", "#00c000", "#00c000", "#00c000"],
      "Harvest gold": ["#ff0000", "#00c000", "#ffb000"],
    } },
  ];
})(globalThis);
