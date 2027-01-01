import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { skillUsage } from "../actions.ts";
import type { Facing, WorldCell } from "./blueprint.ts";
import { projectCells } from "./cells-hash.ts";
import { catalogueLine, planTemplate, type HousePlan } from "./plan.ts";
import { familiesOf, housesOf, nonStarters, TEMPLATES, type Template } from "./templates.ts";

const FACINGS: readonly Facing[] = ["north", "south", "east", "west"];
const DOOR = { x: 0, y: 64, z: 0 };

const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** The call's own order: `projectCells` sorts a list, so each cell is projected alone and the list keeps its order. */
const ordered = (cells: readonly WorldCell[]) => cells.map((cell) => projectCells([cell])[0]);

/** Key order is part of the pin on purpose: stages, bills, sign and roof top are hashed as the producer builds them, so a reorder of keys turns a pin red. */
function planRecord(plan: HousePlan) {
  return {
    batches: plan.batches.map(ordered),
    stages: plan.stages,
    bills: plan.stages.map((stage) => plan.stageBill(stage)),
    sign: plan.sign,
    roofTop: plan.roofTop,
  };
}

/** The house hashes below were taken at commit 608ad01f with a clean tree and re-taken for plan 2026-12-24-door-first Task 1 (the hand door joins the floor call with the block under it; the last call is air only; hanok and minka lose their finish call). Changed: every house's plan, its materials and its catalogue line (stage 1 bill gains the door and its support's cobblestone, e.g. medieval-small catalogue 15 → 16 cobblestone and 1 oak_door). Re-taken for that task's addition: the two wall blocks beside the door go from the walls' call to the door's (the same cells and totals; stage 1 bill gains them, e.g. medieval-small catalogue 9 → 11 oak_planks). Re-taken when the door got a call of its own, with the block under it, right after the floor's call (one call more for every house, every later stage one call on; same stage bills, sign, roof top and catalogue lines). Re-taken when the walls beside the door left the floor's call for a call of their own between it and the door's (in the floor's call they hid the floor behind them from the builder; one call more for every house), log-cabin's with the logs its side logs rest on (stage 1 takes 6 spruce_log, was 2: its stage bills and catalogue line). `PINNED_PLANS` for every house at every facing, door at 0 64 0. The two walls (stone-wall, log-palisade) were added at the T6a commit (59265e6f), their anchor on the same site cell, and are unchanged. */
const PINNED_PLANS: Readonly<Record<string, string>> = {
  "adobe-pueblo north": "f07c8bd06d9310c24765e45a98176474e8b20618a87b53d3e38bfdd54dc0af9c",
  "adobe-pueblo south": "637358c0bf013c48110a9813f78e2df5b19a9fdd3fba49ed8c6a323992425585",
  "adobe-pueblo east": "4517ef55108157735c614529bfeacc60b768554a13222996a8283063d415a4ee",
  "adobe-pueblo west": "55fd449f9741381ccd530b4f0e3af6cad5dc1818401aa4c96a72317de2a327c1",
  "hanok north": "16ce2ca108cc9fcb76b9833b95b0da1335187fdd6763c8adac302b7254b2de5d",
  "hanok south": "a268c3d57d3409781984563969e49fd54849a3f2c7e2b8e1b06d0a9d0e66b9d7",
  "hanok east": "c15d047786ccf9816eb9d1735bba608339a14b057ab87d6153ea65d26ca60e69",
  "hanok west": "a1191bb791e11be63657de4e647eac7186f9ed9b66dfb9d937c72cb5ab79d834",
  "japanese-medium north": "97cbfa7c7e3c7b25dd4a7f938848899bc0c88a738340e672a97a3b90848ad638",
  "japanese-medium south": "0eb795c014f505e054404849eb1aee14cdbe8b496bad15a930b390af252970b0",
  "japanese-medium east": "f47b5f83cf7338161e4693259ac9962556c487af6c4fd1bdf37e59b8888ac34b",
  "japanese-medium west": "517723fb369f8d52cd3fe6f4debd8d3a4ef0fb0f37136e61a92a15a0615df9fd",
  "japanese-small north": "c4ce70b1ce56b1daa20c2ce88cdd404da27111e81fa3243b98138ec44dfcbfff",
  "japanese-small south": "6f352b4b908a21429f5ed440c646062d60b53a8888245a79770bdcf95d0fec3a",
  "japanese-small east": "53d0f8f4b68c7b0566c0a1589fd3482ef04ae333b707b695372412f3bf35de32",
  "japanese-small west": "0d543fe7e9032aef142db1c8807b59c96d391196dc7e62a42d23cbd46c72afd1",
  "log-cabin north": "cbcf48f2aa075a1b1ad2153a4984b3ed49ba802428a2a9ed2d5a9df95681b623",
  "log-cabin south": "93f5c464a9c8af4fc5150cb4f3da680f55366f4630a6b173f6520735657c68a5",
  "log-cabin east": "689af69a0ef90ccc3b335b269c0ca990b07dfdcd03c25e11ebf9620bbbc74d68",
  "log-cabin west": "0209e0ad5140a602409ee14cf8fad09cb4e153032a9636b5df190d0a4d344a63",
  "medieval-medium north": "b4a05e1e7f0baa2747efad63ef35d44170bf52bfc7c1bcf66c7996de2651f647",
  "medieval-medium south": "488e90fd2538fec177f955ebb153649261025b3e7599bcb344b4e3452b033faf",
  "medieval-medium east": "fd815dfca2fe792195a2b282c66b6c11cebc420de7fc5402e1c06bca11c19c7e",
  "medieval-medium west": "41b63c59b352db0da70a1bb2a8314fe3cd5cb49077cff13d0f9c49ce53587e39",
  "medieval-small north": "818074e83e7387641a00dfa8dbb6861e31cacae6ed0071793b5b488ceda8b4c2",
  "medieval-small south": "6ebc8162bc27db760c2ba69209492d9ddac7f62e3ef26d963224dc54be8e705a",
  "medieval-small east": "1a20e3f7f16da2bced9cf9752e25401c170686c7415ace6fac254c2a7190c44c",
  "medieval-small west": "11b122440e6bec096fb9ccda02af5e5cd33415b2ab571f5e34f9b80ce589b5e6",
  "minka north": "562df8887e24becffee770815ffa6cb7265d4156f6842e169d341992aca3410c",
  "minka south": "6bc11412b1d2dc9633da08186321d48bd0dac7729f811f86e3b64932028ca80b",
  "minka east": "a8ef35c83149025fccf0b6c1234f37fe53b075eb53ea202463a83115e540ec17",
  "minka west": "d7da1e4ff9e8ed14f7b7b9db0c77028b8917d72eaf606de4700677bfd1329aef",
  "ndebele-house north": "3e1107e8aca322647dbecdb53e90103032c0d714538952190017f31641720ece",
  "ndebele-house south": "c36db502ae4c2cbaf327a1f4d3927c0b5084c622abacf83e4d9267b7a625758c",
  "ndebele-house east": "1f649fa3ce7db5880ec414c7cebe00fac222de277673e832843dbe2551f89bb4",
  "ndebele-house west": "3c45f9dea5de0a98bf5f4e37ecdde3fdb3b0d95f6bcb5de6e90ec789995f95d9",
  "pagoda-house north": "3a78adef6758f788f3c252ae396017681eeceb8ec3f330dd9d99ecfc9bb784e6",
  "pagoda-house south": "4c25206be953cda11db6eebf95235ec4018f074d8ac682990bad13a13053d33d",
  "pagoda-house east": "a1087d35494b2704b243e0674e9bc37a4661162add3cafe33c769ab11525058e",
  "pagoda-house west": "08c7fe12f1570f721d84c11b6ceeba0f083f9348e9e5b9edfd56011c2cc0894b",
  "rondavel north": "2347f929c51aa57d6b005b966a1d083b1de50db155fcc0ee1a65252972bf4f4c",
  "rondavel south": "745433b0d2f8fd9f92426a784e4b3d81c72074458d2a86eb8c1d33bbfabff69d",
  "rondavel east": "4211065403452ea1125a19c5113e9c3c37c2b091bbded2285061ad81e1e71855",
  "rondavel west": "9fc0b915b11a98126653bf4d0b3b4fac43624cee7bfcca77cad6d2938f6a5eae",
  "rustic-medium north": "271f531a8dcff54320e566ce7e37a43f5e22f4344480484db405aa91d69af169",
  "rustic-medium south": "9169698ce4d8e1ba216535cfe019ca797ac7da438e7a10967258de2d57755e00",
  "rustic-medium east": "b6a055b8c6ce58a50822bcbf71107b5885bef7826f415640a07e2dcdb2d31ebe",
  "rustic-medium west": "c6e8a6e005545f5fc21438bffc979377c99d8f6ca75226067fc263790536eece",
  "rustic-small north": "8ec21678ac77d3d97e463a53991a079e37dea30ba5bcf871c629d8a5c6af96d3",
  "rustic-small south": "b092631c30506a4d6940c5a19e617cb3ee1abb372b72ec9afec5bc26347e5ba9",
  "rustic-small east": "8e2f9a03a633d7931078f4aabf8a77929f8f5ee200ac474f4eae183af46f2ebe",
  "rustic-small west": "5ee89ece8f8cc266529a4c85660d5965f0e5493fd5ad2a3ec7a7601439863c10",
  "sahel-mud-house north": "a5b510d8bc60b3a5b4ddc053c0b296e34ea9d525a6cd2d51afa8b855a13804f1",
  "sahel-mud-house south": "9099386638d22d0d1a838e31f3cf2e03d5b0d7ab377cf6422c73572d48b25874",
  "sahel-mud-house east": "fdadbc1ca2442b6ce928f701b35f027f47dbc327c53ad01c4ad523b62f306156",
  "sahel-mud-house west": "2688b9bf0d327487aee98970e9f2a0b1ed317d6f299ac83bfe1ebae938c1e950",
  "saltbox north": "4503bfcb01d54eed30145f87333c9c009031a09f866e59dcb4e5bb1227549f90",
  "saltbox south": "1c3ce066852166e90b9b3074f65a4aa4e547a0b9dc21e0fb7045db0fc71f1e51",
  "saltbox east": "b0006a0b326b893db305349ce4375cd1a904e317a1b4ba39577469ac6d60ccaf",
  "saltbox west": "a8bfc2cfa0b8e85253f5eb599f054f52aff07926a06a2df57ff704e26f031fb4",
  "stone-wall north": "edd69ebc6229ef60eedc685f7c321e6c54467c25e9c38187bcd1cd8047f92230",
  "stone-wall south": "2e4219721c8e07e652b5140e967aaf507c869033327d162bf385872e7a1b54f0",
  "stone-wall east": "8b7dbe00dd4a4125e1c31908bcd0735e9acfab7065fe4c5c6d1f1ad6ba3f2d6d",
  "stone-wall west": "dbd87a5ea11b9fb264cf35887ac5c6527aad46e62675e3d6860acc6d91d353ec",
  "log-palisade north": "82f8049c99db9832f8274aad0d337618d6498fdf848aed86df537448b7c37ebe",
  "log-palisade south": "fc0fe51486a463ae92c1f15c6be5de863d7a8e3e63d71de80b7baab1cce13f59",
  "log-palisade east": "84ed8afc8cb632c9a9b193147f3529b7c9e26a4fc826310f2547a709710b7a92",
  "log-palisade west": "36f0a9879b0de8e91b3712db1c3aef2868b0cabe811c16ea44683e752fd1276b",
  // The four warehouse designs, added with their files (plan 2026-12-28-warehouse-buildings Task 3).
  "big-barn north": "36a687a96324c19fd35ee9067698c23221cfd5dcc14879971cd16eb1ff3e3abc",
  "big-barn south": "1616b72cad40d5e27269d76908d0c6bdbf3abb339be2ab4c551395f89f73f12d",
  "big-barn east": "ddd97e50d195c14d1182912f68b8e69a237f5acdfd9ce6e7687b4a93145b68ca",
  "big-barn west": "548f568bf851bd6480f9bf5a998f26ce2332c93fbaf6cd5edde7b1bad1f6e986",
  "granary north": "0d6453af047ef057053b911afe1a00ba8a0d81da49eb4b40e01b71509bedc3a0",
  "granary south": "dd29993a2d9aecc2661ad2b4d1fbae47cbc806ed1115a10f299be07b213c113c",
  "granary east": "29fe6dd6b564678c57dd01e47a7b6db49b64c08cf3539657f629f1584f580fca",
  "granary west": "359c607b0848d9ea9841d6f8bf216c24c3a00c4d162333282f95869aef17e838",
  "kura north": "b152470ddd14dff1b4e87be74c72a974e9e58834d69e450141c2004c8c545e45",
  "kura south": "128c629487a7c0da2bcb38d966e0d472eb674abd7b2f9f9e12606a36e1fb3e5f",
  "kura east": "c82b594dc41eae20d131367b1659867f5ab3b2f10d26864f5b0eeca5fcf85f6e",
  "kura west": "96aec08b3673c78e9fbb6d546c30653bd6dc0d80198c0c84f8fd4f7fc3bcb094",
  "tithe-barn north": "3b6a908cdfedd4a1b0aea1e097d75117e3caff3911519fc31b83cbce4538af67",
  "tithe-barn south": "bddb250dfedb78679fd3c1df3023244a593414b93bf1381ca2faa379ece85852",
  "tithe-barn east": "4ca78e9d2e26dd417d12f1b70b5acbd09edae706894832a10993c11eeec35fba",
  "tithe-barn west": "270143f5931544c680afde632688d95b1308a0c0da101440e439947a988c6122",
};

/** `PINNED_MATERIALS`: every template built with cobblestone walls and roof (`materials`), facing north: the houses at 608ad01f, the two walls at the T6a commit. */
const PINNED_MATERIALS: Readonly<Record<string, string>> = {
  "adobe-pueblo": "98d486688e5f2c94cddcb5a3b8261efcc07b7f67f880c85345e59df68a4b55c8",
  "hanok": "88bb5e60e157739b447313486b6f3452a1f37dc17a6c9934b8f42a2113df9aa9",
  "japanese-medium": "67dae02114d68e3a48f42022789030951f7deeece250c2a0652be4f06e47ce19",
  "japanese-small": "14bdacf96c0c07c9205e8c15ba9f555b002a4adc15b4ba5b55190f592f58cd3d",
  "log-cabin": "ed41e2741e34a99b4eeee9423adceb44895e4f46396ef5cb4abfe92dcda76c53",
  "medieval-medium": "2e7f28041ca496deab99d03d4b0312dc56fdafab16e2940cea7d696cd198476d",
  "medieval-small": "d333664dbcf98113abdcd01394188c755c240d4aa4daa8dbf2fc6d222fced7cd",
  "minka": "5f4e1b9442f368db58faa1f1165b64e5203c1b6ea5c9e3a3bde693de13c8e296",
  "ndebele-house": "cb4c9ac88053d0b60190c3a783a2bfbbd41b0a23ee5712ce32178a9c243796c2",
  "pagoda-house": "d21a63d41bc183e96a3d717adce798d0f63a81389ddf1e8d15cb28cf23b95898",
  "rondavel": "3848d376d3d7d8d42db67dc9d184ad520087d5c5e31a10ff2053ef0c3127d38b",
  "rustic-medium": "2e7f28041ca496deab99d03d4b0312dc56fdafab16e2940cea7d696cd198476d",
  "rustic-small": "d333664dbcf98113abdcd01394188c755c240d4aa4daa8dbf2fc6d222fced7cd",
  "sahel-mud-house": "3ed4cd97534a60968032a8c81e740e5558a8494d9a36816570d0723881a09967",
  "saltbox": "64ebe2b30bba5be906a32a2f9e97e2ac0d57868c883dc89bf1631b38e5a6beb6",
  "stone-wall": "edd69ebc6229ef60eedc685f7c321e6c54467c25e9c38187bcd1cd8047f92230",
  "log-palisade": "82f8049c99db9832f8274aad0d337618d6498fdf848aed86df537448b7c37ebe",
  "big-barn": "97580aa521cdec02b6a486c8cbcccbd0601bd7f3b89f6aeb96f4dba1a90d7aeb",
  "granary": "16d73f1109ad60faf4bd072e516dd3b073a5582dda90e7cd5f5669e07c0ddcca",
  "kura": "b4fc80cd4e9bc0e2f2ddfe195ae0a5dfa00eb31b6dc14d4a509d5b470c0739a4",
  "tithe-barn": "59be0656adae54c3117c5959bcf102f6cba6e4228ad2203977f575526b52fdd0",
};

/** `PINNED_USAGE`: the full build usage line of each family as it is now, re-taken 2027-01-01 where the small home takes 26 full blocks, not 25 (plan 2027-01-01-small-home-door-roof Task 2; before it re-taken 2026-12-31 where "near you" for "where you stand" (plan 2026-12-27-collab-live-finds Task 5) joined the shorter temporary-house sentence (plan 2026-12-26-l7-body-tools Task 5; before them the small-home sentence after the walls clause and the list form out, plan 2026-12-24-small-homes Task 5; before it the walls clause and the send-first order, plan a3 T16)). */
const PINNED_USAGE: Readonly<Record<string, string>> = {
  "africa": "b2589cd31b25fc0a91a634ebe1a845b5ddfdc52beeb5828e0fac2ef9b960a428",
  "east-asia": "282ea68aeb0b4b1c38a571b14ea81ae90a44e5f04abe3a5f64a7458ad7eea618",
  "europe": "18656d3da31bc6831a86c5e49c9a5d10c5614d6cbc201c67d9fcb61b3cb38782",
  "north-america": "09fd72e350cfb7b462c2428d9cd56ad81b4689969fa611505917e3e2f50f8cc2",
};

/** `PINNED_HOUSE_USAGE`: the houses-only build usage line of each family, re-taken 2026-12-31 with the same two sentences (before them with the list form out, plan 2026-12-24-small-homes Task 5; before it, at 608ad01f: the house text the walls clause leaves as it was). */
const PINNED_HOUSE_USAGE: Readonly<Record<string, string>> = {
  "africa": "249b67ff8d2be68535b0a5a410c6846e23b71907de440bc093d2e58544bdbbca",
  "east-asia": "170f5033a146025bb6f560768c5a1e1106de7ed872045afd2721bf2e5c8dfc3b",
  "europe": "b7752b1df772f7887d68fd776404e962134bc04e6d105dc4d61f056357a21a38",
  "north-america": "a80954053b10f7322547eeb7dac61c25828ae17a7e8be8ccc626aef59ff38168",
};

/** `PINNED_CATALOGUE`: the catalogue line of each shipped house, at 608ad01f (walls have no catalogue line in the house lists). */
const PINNED_CATALOGUE: Readonly<Record<string, string>> = {
  "adobe-pueblo": "c980c24278abd970475d36325066d4b57ba185aab302310e80b7c1963045eab8",
  "hanok": "eff1f5e9c83627678c31062813e0debc31cbcf902b0b9d78b1b5b6564b54c3db",
  "japanese-medium": "11158aab0db058d59563bdf6eaf901adacbdac35ab89c3a6105492f924c6ed70",
  "japanese-small": "cf5e591a16cbd870e3729d777b5ce8ef6a3117cfbb0889b51bde796832e278df",
  "log-cabin": "bcd006048cc9db2cf5313816d6b12e60423d536ea75730c07fad6e991d1586d4",
  "medieval-medium": "766e8d88348887160b9efeef7302b4920c8f63ce84dd0c4116d240708ebc2e14",
  "medieval-small": "7e2a03d2d951f193182ca8931d80de7f5ae28b1e3d950b36f0754c13bca78ba3",
  "minka": "4a763fa0e1350f6557abce04c3229aa968ec6581929737e638c41e18ac03ab71",
  "ndebele-house": "eede7f6be939a6686332505354faa20662f0f65b65dfb33109de5acd38e48751",
  "pagoda-house": "71ae6c7e98ade5bdf52ac8830e76dc784ec3cb96e4caafc94e0f35d7cea0fe3d",
  "rondavel": "e59448c59ff174532b58cd2873f96d8a544cf2540c2df043bad24e6965dcc2ba",
  "rustic-medium": "e9686cf6fc54b2d07a31cb41b1007dca6cc0d29b726f795e8badf359cecf11e1",
  "rustic-small": "aaa41ea3fba98e3d6257d086ab8bf3ccf0e6bf6909b3757ba1d13187a88e726e",
  "sahel-mud-house": "4189efea938ae8bb7a9827bd5b85c39b0900413c2bebf31d8777fa855c30aa21",
  "saltbox": "57f41a950b95aaf4bb275dffe8553f312902d60c100f9defbe3068a3b9288159",
};

// The starters (small-home-<family>) are not pinned here: small-home.test.ts checks their cells match and their bill. This walk pins the shipped non-starter files.
const templateIds = nonStarters(TEMPLATES).map((template) => template.id).sort();

test("every shipped template's calls, stages, bills, sign and roof top are pinned at every facing", () => {
  assert.equal(Object.keys(PINNED_PLANS).length, templateIds.length * 4);
  for (const id of templateIds) {
    for (const facing of FACINGS) {
      const key = `${id} ${facing}`;
      const plan = planTemplate(TEMPLATES.get(id)!, { door: DOOR, facing });
      assert.ok(key in PINNED_PLANS, key);
      assert.equal(hashOf(planRecord(plan)), PINNED_PLANS[key], key);
    }
  }
});

test("a house built with other blocks keeps its pinned calls", () => {
  assert.equal(Object.keys(PINNED_MATERIALS).length, templateIds.length);
  for (const id of templateIds) {
    const plan = planTemplate(TEMPLATES.get(id)!, { door: DOOR, facing: "north" }, { wall: "cobblestone", roof: "cobblestone" }, {});
    assert.ok(id in PINNED_MATERIALS, id);
    assert.equal(hashOf(planRecord(plan)), PINNED_MATERIALS[id], id);
  }
});

/** The shipped houses alone: the pinned build lines are the houses' lines, the walls clause (T10) comes after them. */
const HOUSES_ONLY: ReadonlyMap<string, Template> = new Map(housesOf(TEMPLATES).map((template): [string, Template] => [template.id, template]));

test("every family's build usage line is pinned", () => {
  const families = familiesOf(TEMPLATES);
  assert.equal(Object.keys(PINNED_USAGE).length, families.length);
  for (const family of families) {
    assert.ok(family in PINNED_USAGE, family);
    assert.equal(hashOf(skillUsage("build", family)), PINNED_USAGE[family], family);
  }
});

test("every family's houses-only build line is unchanged by the walls clause", () => {
  for (const family of familiesOf(TEMPLATES)) {
    assert.ok(family in PINNED_HOUSE_USAGE, family);
    assert.equal(hashOf(skillUsage("build", family, HOUSES_ONLY)), PINNED_HOUSE_USAGE[family], family);
  }
});

test("every family's build line is its pinned houses' line, then the walls clause (plan 2026-11-29-build-engine-stages-order-registry-a1 T10)", () => {
  for (const family of familiesOf(TEMPLATES)) {
    const line = skillUsage("build", family);
    assert.ok(line.startsWith(`${skillUsage("build", family, HOUSES_ONLY)}. Walls: {"skill":"build","structure":"wall"`), family);
  }
});

// Spec 2026-12-24-small-homes D6: the build line names the small home's first use with its full blocks, never a list of block ids.
test("a build line names the small home's first use in words and never asks for a list of block ids (plan 2026-12-24-small-homes Task 5, spec D6)", () => {
  assert.match(skillUsage("build", "europe"), /\. \{"skill":"build","template":"small-home-europe","own":true\} is a small home to start: \d+ full blocks of any kind, door and sign later$/u);
  for (const family of familiesOf(TEMPLATES)) assert.equal(skillUsage("build", family).includes(`"materials":[`), false, family);
});

test("every shipped house's catalogue line is pinned", () => {
  const houses = housesOf(TEMPLATES);
  assert.equal(Object.keys(PINNED_CATALOGUE).length, houses.length);
  for (const house of houses) {
    assert.ok(house.id in PINNED_CATALOGUE, house.id);
    assert.equal(hashOf(catalogueLine(house)), PINNED_CATALOGUE[house.id], house.id);
  }
});
