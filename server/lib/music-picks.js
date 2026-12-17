// "Picked for Christmas": recordings checked by hand to be free to play in
// public, and songs that are themselves old enough to be public domain (no
// post-1930 carols). Each is looked up at its source when the list is shown,
// and its license is checked there again (lib/music.js): a pick whose source
// changed its license drops out by itself.
//
//   source "commons": key = the Wikimedia Commons file name
//   source "archive": key = "<Internet Archive item>/<file name>"
//   title / creator: nicer names than the source's (optional)
//
// Kevin MacLeod (incompetech.com): his own arrangements, CC BY. The US Air
// Force, Army, Navy and Marine bands: works of the US government, public
// domain (only traditional carols and the bands' own arrangements here).
const mac = (key, title) => ({ source: "commons", key, title, creator: "Kevin MacLeod", group: "Kevin MacLeod" });
const usaf = (key, title) => ({ source: "commons", key, title, group: "US Air Force Band" });

export const PICKS = [
  mac("Jingle Bells (ISRC USUAN1100187).mp3", "Jingle Bells"),
  mac("Deck the Halls B (ISRC USUAN1100368).mp3", "Deck the Halls (B)"),
  mac("Deck the Halls A (ISRC USUAN1100263).mp3", "Deck the Halls (A)"),
  mac("We Wish you a Merry Christmas (ISRC USUAN1100369).mp3", "We Wish You a Merry Christmas"),
  mac("Up on a Housetop (ISRC USUAN1100365).mp3", "Up on a Housetop"),
  mac("Sugar Plum Breakdown (ISRC USUAN1100624).mp3", "Sugar Plum Breakdown"),
  mac("Sugar Plum Dark Mix (ISRC USUAN1100623).mp3", "Sugar Plum Dark Mix"),
  mac("Dance of the Sugar Plum Fairies (ISRC USUAN1100270).mp3", "Dance of the Sugar Plum Fairies"),
  mac("Christmas Rap (ISRC USUAN1500080).mp3", "Christmas Rap"),
  mac("Angels We Have Heard on High (ISRC USUAN1100329).mp3", "Angels We Have Heard on High"),
  mac("Oh, Christmas Tree (ISRC USUAN1100366).mp3", "O Christmas Tree"),
  mac("Oh Holy Night (ISRC USUAN1100127).mp3", "O Holy Night"),
  mac("It Came Upon a Midnight Clear (ISRC USUAN1100191).mp3", "It Came Upon a Midnight Clear"),
  mac("Oh, Little Town of Bethlehem (ISRC USUAN1100307).mp3", "O Little Town of Bethlehem"),
  mac("Jingle Bells (Calm) (ISRC USUAN1100188).mp3", "Jingle Bells (Calm)"),
  mac("Nouvelle Noel (ISRC USUAN1700072).mp3", "Nouvelle Noël"),
  mac("The Snow Queen (ISRC USUAN1100872).mp3", "The Snow Queen"),
  usaf("Jingle Bells (2020) - Starlifter and Roots in Blue - United States Air Force Band of Mid-America.mp3", "Jingle Bells"),
  usaf("Ring the Bells (2020) - Starlifter and Roots in Blue - United States Air Force Band of Mid-America.mp3", "Ring the Bells"),
  usaf("The First Noel (2020) - Starlifter and Roots in Blue - United States Air Force Band of Mid-America.mp3", "The First Noel"),
  usaf("Joy to the World - Diplomats - United States Air Force Band.mp3", "Joy to the World"),
  usaf("Go Tell It on the Mountain - Diplomats - United States Air Force Band.mp3", "Go Tell It on the Mountain"),
  usaf("It Came Upon the Midnight Clear - Diplomats - United States Air Force Band.mp3", "It Came Upon the Midnight Clear"),
  usaf("O Come, O Come Emmanuel - Diplomats - United States Air Force Band.mp3", "O Come, O Come Emmanuel"),
  usaf("Le Divin Enfant - Galaxy Brass - United States Air Force Band of the Rockies.mp3", "Il est né, le divin Enfant"),
  usaf("Silent Nights - Concert Band - United States Air Force Band of the Rockies.mp3", "Silent Night"),
  usaf("In the Bleak Midwinter - Stellar Brass - United States Air Force Band of the Rockies.mp3", "In the Bleak Midwinter"),
  usaf("The Merry Bells of Speyer - Stellar Brass - United States Air Force Band of the Rockies.mp3", "The Merry Bells of Speyer"),
  { source: "archive", key: "DeckTheHalls_163/Deck_the_Halls_USAFB.mp3", title: "Deck the Halls", creator: "US Air Force Band", group: "US Air Force Band" },
  { source: "archive", key: "Holiday_Music_Selections-10648/United_States_Marine_Band_-_We_Wish_You_a_Merry_Christmas.mp3", title: "We Wish You a Merry Christmas", creator: "US Marine Band", group: "US Marine Band" },
  { source: "archive", key: "Holiday_Music_Selections-10648/United_States_Marine_Band_-_Away_in_a_Manger.mp3", title: "Away in a Manger", creator: "US Marine Band", group: "US Marine Band" },
  { source: "archive", key: "HappyHolidays_495/GoTellItOnTheMountain.mp3", title: "Go Tell It on the Mountain", creator: "US Navy Band", group: "US Navy Band" },
  { source: "archive", key: "HappyHolidays_495/WeWishYouAMerryChristmas.mp3", title: "We Wish You a Merry Christmas", creator: "US Navy Band", group: "US Navy Band" },
  { source: "archive", key: "HolidayWishes/11JoyToTheWorld.mp3", title: "Joy to the World", creator: "US Navy Band", group: "US Navy Band" },
  { source: "archive", key: "WhatChildIsThis_710/greensleeves.mp3", title: "What Child Is This (Greensleeves)", creator: "US Army Field Band Soldiers' Chorus", group: "US Army Field Band" },
  { source: "commons", key: "O Come, O Come Emmanuel - United States Army Band.opus", title: "O Come, O Come Emmanuel", creator: "US Army Band", group: "US Army Band" },
  { source: "commons", key: "S^ulPO2020 Jingle Bell.wav", title: "Jingle Bells", creator: "Seoul Philharmonic Orchestra", group: "Orchestras" },
  { source: "commons", key: "Tchaikovsky - Dance of the Sugar Plum Fairy - The Nutcracker.ogg", title: "Dance of the Sugar Plum Fairy (The Nutcracker)", group: "Orchestras" },
  { source: "commons", key: "Corelli - Concerto Grosso in G minor - Christmas Concerto - part 1.ogg", title: "Christmas Concerto (part 1)", creator: "Advent Chamber Orchestra", group: "Orchestras" },
];
