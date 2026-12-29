import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { filesActions } from "../dist/snowluma/extended/files.js";

const specs = new Map(filesActions.map((spec) => [spec.action, spec]));
const schema = (action) => specs.get(action).schema;
const json = (action) => z.toJSONSchema(schema(action), { target: "draft-7", io: "input" });
const group = { group_id: 20001 };
const user = { user_id: 10001 };
const file = { ...group, file_id: "/file-1" };
const folder = { ...group, folder_id: "/folder-2" };
const upload = "upload://" + "x".repeat(24);
const inline = "base64://aGVsbG8=";
const face = { emoji_id: "face-1" };
const fileset = { fileset_id: "set-1" };
const album = { ...group, album_id: "album-1" };
const albumUpload = { ...album, album_name: "活动记录", file: upload };
const photo = { ...album, lloc: "photo-1" };
const sources = [
  "/etc/passwd",
  "../secret",
  "C:\\temp\\local",
  "file:///tmp/a",
  "https://example.com/file",
  "//example.com/file",
  "upload://short",
  "base64://invalid!",
];
const examples = {
  upload_group_file: ["group", { ...folder, file: upload, name: "报告.pdf" }, { file_id: "/file-1" }],
  upload_private_file: ["user", { ...user, file: inline, upload_file: false }, { file_id: null }],
  delete_group_file: ["group", file, null],
  move_group_file: ["group", { ...file, parent_directory: "/", target_directory: "/folder-2" }, null],
  rename_group_file: ["group", { ...file, new_name: "新报告.pdf" }, { ok: true }],
  create_group_file_folder: [
    "group",
    { ...group, name: "资料", parent_id: "/" },
    { groupItem: { folderInfo: { folderId: "/folder-2" } } },
  ],
  delete_group_file_folder: ["group", folder, null],
  rename_group_file_folder: ["group", { ...folder, new_folder_name: "新资料" }, null],
  delete_group_folder: ["group", folder, null],
  trans_group_file: ["group", file, { ok: true }],
  get_file: ["read", { file_id: "media-1.image" }],
  get_image: ["read", { file: "{F123-456}.jpg" }],
  get_record: ["read", { file: "voice-2.amr", out_format: "mp3" }],
  ocr_image: ["read", { image: "img_1" }],
  ".ocr_image": ["read", { image: "img_1" }],
  add_custom_face: ["account", { file: inline }, face],
  delete_custom_face: ["account", face, null],
  modify_custom_face: ["account", { ...face, desc: "新备注" }, null],
  move_custom_face_to_front: ["account", face, null],
  download_file: ["account", { base64: "aGVsbG8=", name: "hello.txt" }, { file: upload }],
  create_flash_task: [
    "account",
    { files: [upload, { file: upload, name: "a.txt" }], name: "资料", thumb_path: upload },
    { ...fileset, task_id: "set-1" },
  ],
  get_fileset_info: ["read", fileset],
  get_flash_file_list: ["read", fileset],
  list_filesets: ["read", {}],
  get_flash_file_url: ["read", { ...fileset, file_index: 0 }],
  get_share_link: ["read", fileset],
  delete_flash_file: ["account", fileset, null],
  rename_flash_file: ["account", { ...fileset, new_name: "新资料" }, null],
  download_fileset: ["read", { ...fileset, file_name: "a.txt" }],
  send_flash_msg: ["session", { ...fileset, ...user }, { message_id: 0 }],
  get_fileset_id: ["read", { share_code: "https://qfile.qq.com/q/abC123" }],
  upload_image_to_qun_album: ["group", { ...albumUpload, file: inline }, null],
  upload_video_to_qun_album: ["group", albumUpload, { id: "video-1" }],
  do_group_album_comment: ["group", { ...photo, content: "拍得很好" }, { id: "comment-1" }],
  set_group_album_media_like: ["group", { ...photo, batch_id: "1700000000" }, { id: "like-1", status: 1 }],
  cancel_group_album_media_like: ["group", { ...album, batch_id: "1700000000" }, { id: null, status: null }],
  del_group_album_media: ["group", { ...album, lloc: "video-1" }, { success: true }],
};

function reject(action, args) {
  assert.equal(schema(action).safeParse(args).success, false, action + " accepted invalid input");
}

test("every file action has a closed, documented schema and the intended access and receipt", () => {
  assert.deepEqual(
    filesActions.map((spec) => spec.action),
    Object.keys(examples),
  );
  for (const [action, [scope, args, result]] of Object.entries(examples)) {
    const spec = specs.get(action);
    assert.equal(spec.access, scope === "read" ? "read" : "write", action);
    assert.equal(spec.scope, scope === "read" ? undefined : scope, action);
    assert.match(spec.title, /\p{Script=Han}/u, action);
    assert.match(spec.options.description, /\p{Script=Han}/u, action);
    assert.deepEqual(spec.schema.parse(args), args, action);
    reject(action, { ...args, extra: true });
    const input = json(action);
    assert.equal(input.type, "object", action);
    assert.equal(input.additionalProperties, false, action);
    for (const [field, property] of Object.entries(input.properties)) {
      assert.ok(property.description, action + "." + field);
    }
    for (const field of input.required ?? []) {
      const missing = { ...args };
      delete missing[field];
      reject(action, missing);
    }
    if (scope === "group" || scope === "user") {
      const target = scope + "_id";
      assert.ok(input.required.includes(target), action);
      for (const bad of [0, -1, 1.2, "20001", Number.MAX_SAFE_INTEGER + 1])
        reject(action, { ...args, [target]: bad });
      reject(action, { ...args, ...(scope === "group" ? user : group) });
    }
    if (scope === "account") {
      reject(action, { ...args, ...group });
      reject(action, { ...args, ...user });
    }
    if (scope !== "read") assert.deepEqual(spec.options.receipt.parse(result), result, action);
    if (/^(delete_|del_)/.test(action)) assert.equal(spec.options.destructive, true, action);
  }
});

test("file sources accept only upload handles or supported inline media", () => {
  for (const action of [
    "upload_group_file",
    "upload_private_file",
    "add_custom_face",
    "upload_image_to_qun_album",
    "upload_video_to_qun_album",
  ]) {
    const args = examples[action][1];
    schema(action).parse({ ...args, file: upload });
    if (action === "upload_video_to_qun_album") reject(action, { ...args, file: inline });
    else schema(action).parse({ ...args, file: inline });
    for (const file of sources) reject(action, { ...args, file });
  }
});

test("file uploads preserve folder aliases without ambiguous destinations", () => {
  for (const action of ["upload_group_file", "upload_private_file"]) {
    const args = examples[action][1];
    reject(action, { ...args, upload_file: "false" });
    reject(action, { ...args, name: "folder/file.pdf" });
  }
  const args = { ...group, file: upload };
  schema("upload_group_file").parse(args);
  schema("upload_group_file").parse({ ...args, folder: "/" });
  reject("upload_group_file", { ...args, folder: "/", folder_id: "/folder-2" });
  assert.deepEqual(json("upload_group_file").not, { required: ["folder", "folder_id"] });
  assert.match(specs.get("upload_private_file").options.description, /发送/);
});

test("group files keep native directory IDs and prevent ambiguous renames or root deletion", () => {
  const rename = "rename_group_file_folder";
  schema(rename).parse({ ...folder, name: "资料" });
  assert.deepEqual(json(rename).oneOf, [{ required: ["new_folder_name"] }, { required: ["name"] }]);
  reject(rename, folder);
  reject(rename, { ...folder, name: "甲", new_folder_name: "乙" });
  for (const action of ["delete_group_folder", "delete_group_file_folder", rename]) {
    for (const folder_id of ["/", ".", "/.", "/.."]) reject(action, { ...examples[action][1], folder_id });
  }
  for (const name of ["", "  ", ".", "..", "../a", "a\\b", "a\0b", "C:foo", "a\nb"]) {
    reject(rename, { ...folder, name });
    reject("rename_group_file", { ...file, new_name: name });
    reject("create_group_file_folder", { ...group, name });
  }
  reject("delete_group_file", { ...group, file_id: "https://example.com/id" });
  reject("move_group_file", { ...file, parent_directory: "/", target_directory: "/dir/subdir" });
});

test("cache and OCR inputs admit message IDs only, including both OCR spellings", () => {
  const badIds = [...sources, upload, inline, "sub/file", "file..jpg", "%2Fetc", ".", "", "a\0b"];
  for (const action of ["get_file", "get_image", "get_record"]) {
    assert.deepEqual(json(action).oneOf, [{ required: ["file"] }, { required: ["file_id"] }]);
    reject(action, {});
    reject(action, { file: "image_1", file_id: "image_2" });
    for (const key of ["file", "file_id"]) {
      schema(action).parse({ [key]: "cached-1" });
      for (const id of badIds) reject(action, { [key]: id });
    }
  }
  for (const action of ["ocr_image", ".ocr_image"]) {
    for (const image of badIds) reject(action, { image });
  }
  assert.deepEqual(json("ocr_image"), json(".ocr_image"));
  const formats = ["mp3", "amr", "wma", "m4a", "spx", "ogg", "wav", "flac"];
  assert.deepEqual(json("get_record").properties.out_format.enum, formats);
  for (const out_format of formats) schema("get_record").parse({ file_id: "record", out_format });
  reject("get_record", { file: "record", out_format: "aac" });
  reject("get_image", { file: "image", out_format: "wav" });
});

test("saved faces use a bounded emoji_id and support clearing a description", () => {
  for (const action of ["delete_custom_face", "modify_custom_face", "move_custom_face_to_front"]) {
    for (const emoji_id of ["", 1, "a".repeat(129), ...sources]) reject(action, { emoji_id });
  }
  schema("modify_custom_face").parse(face);
  schema("modify_custom_face").parse({ ...face, desc: "" });
  reject("modify_custom_face", { ...face, desc: "a\0b" });
});

test("download_file only accepts bounded, plain base64 and cannot replay a host path", () => {
  const action = "download_file";
  const args = { base64: "YQ==" };
  schema(action).parse(args);
  assert.deepEqual(Object.keys(json(action).properties), ["base64", "name"]);
  assert.equal(specs.get(action).options.destructive, true);
  assert.match(json(action).properties.name.description, /覆盖/);
  schema(action).parse({ base64: "A".repeat(384 * 1024) });
  for (const base64 of ["", "a===us", "YQ", inline, upload, "A".repeat(384 * 1024 + 4)]) {
    reject(action, { base64 });
  }
  for (const name of [".", "..", "../a", "/tmp/a", "a\\b", "a\0b"]) reject(action, { ...args, name });
  reject(action, { url: "https://example.com" });
  reject(action, { ...args, url: "https://example.com" });
  reject(action, { ...args, headers: { accept: "*/*" } });
  assert.equal(specs.get(action).options.receipt.safeParse({ file: "/tmp/hello.txt" }).success, false);
});

test("flash tasks require uploaded references in every native source position", () => {
  const action = "create_flash_task";
  const files = json(action).properties.files.anyOf;
  assert.deepEqual(
    files.map((s) => s.type),
    ["string", "object", "array"],
  );
  assert.equal(files[1].additionalProperties, false);
  assert.deepEqual(files[2].items.anyOf, files.slice(0, 2));
  assert.equal(specs.get(action).options.receipt.safeParse({ ...fileset, task_id: "other" }).success, false);
  for (const files of [upload, { file: upload }, [upload], [{ file: upload, name: "图.png" }]]) {
    schema(action).parse({ files });
  }
  for (const files of [
    [],
    Array(101).fill(upload),
    [null],
    [[upload]],
    { name: "x" },
    { file: upload, url: "x" },
  ]) {
    reject(action, { files });
  }
  for (const file of [inline, ...sources]) {
    reject(action, { files: file });
    reject(action, { files: { file } });
    reject(action, { files: [upload, file] });
    reject(action, { files: [upload, { file, name: "图.png" }] });
    reject(action, { files: upload, thumb_path: file });
  }
  reject(action, { files: { file: upload, name: "../图.png" } });
});

test("flash URL selection and share codes cannot silently resolve another file or arbitrary host", () => {
  for (const action of ["get_flash_file_url", "download_fileset"]) {
    schema(action).parse(fileset);
    schema(action).parse({ ...fileset, file_index: 0 });
    for (const file_index of [-1, 1.5, "0"]) reject(action, { ...fileset, file_index });
    reject(action, { ...fileset, file_index: 0, file_name: "a.txt" });
  }
  reject("get_flash_file_url", { ...fileset, file_name: "a.txt" });
  assert.deepEqual(json("download_fileset").not, { required: ["file_name", "file_index"] });
  assert.match(specs.get("download_fileset").options.description, /不下载/);
  schema("get_fileset_id").parse({ share_code: "abC123" });
  for (const share_code of [
    ...sources,
    "https://qfile.qq.com.example.com/q/a",
    "https://qfile.qq.com@other.example/q/a",
    "https://qfile.qq.com/q/../a",
    "https://qfile.qq.com/other/a",
    "http://qfile.qq.com/q/a",
    "https://qfile.qq.com/q/",
  ])
    reject("get_fileset_id", { share_code });
});

test("flash sharing requires one concrete destination and uses the message_id sentinel", () => {
  const action = "send_flash_msg";
  schema(action).parse({ ...fileset, ...group });
  reject(action, fileset);
  reject(action, { ...fileset, ...user, ...group });
  reject(action, { ...fileset, group_id: 0 });
  reject(action, { ...fileset, user_id: "10001" });
  assert.deepEqual(json(action).oneOf, [{ required: ["group_id"] }, { required: ["user_id"] }]);
  assert.match(specs.get(action).options.description, /message_id.*0/);
  assert.equal(specs.get(action).options.receipt.safeParse({ message_id: 1 }).success, false);
});

test("album writes require the album, locator or batch in the native format", () => {
  for (const action of ["upload_image_to_qun_album", "upload_video_to_qun_album"]) {
    reject(action, { ...albumUpload, album_name: " " });
    reject(action, { ...albumUpload, album_id: "" });
  }
  for (const action of ["set_group_album_media_like", "cancel_group_album_media_like"]) {
    schema(action).parse({ ...album, batch_id: "1700000000" });
    schema(action).parse({ ...photo, batch_id: "1700000000" });
    for (const batch_id of [0, 1700000000, "", "-1", "1.2", "1e2", "123x", " 12"]) {
      reject(action, { ...photo, batch_id });
    }
    reject(action, { ...photo, batch_id: "1700000000", lloc: "" });
    assert.equal(specs.get(action).options.idempotent, true);
  }
  for (const action of ["do_group_album_comment", "del_group_album_media"]) {
    reject(action, { ...examples[action][1], lloc: "https://example.com/image" });
  }
  reject("do_group_album_comment", { ...photo, content: " " });
  const comment = specs.get("do_group_album_comment").options.receipt;
  assert.deepEqual(comment.parse({ id: "1", content: [], clientKey: "omitted" }), { id: "1" });
});
