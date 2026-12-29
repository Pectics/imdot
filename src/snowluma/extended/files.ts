import { z } from "zod";
import { fileRef, groupId, read, resource, text, uploaded, userId, write } from "./spec.js";

// SnowLuma resolves some aliases by taking the first nonempty value. Reject
// ambiguous targets and publish the same restriction to discovery clients.
function choice<T extends z.ZodRawShape>(
  shape: T,
  a: keyof T & string,
  b: keyof T & string,
  optional = false,
) {
  return z
    .strictObject(shape)
    .refine(
      (args: Record<string, unknown>) => {
        const selected = Number(args[a] !== undefined) + Number(args[b] !== undefined);
        return optional ? selected <= 1 : selected === 1;
      },
      a + " 和 " + b + (optional ? " 不能同时提供" : " 必须二选一"),
    )
    .meta(optional ? { not: { required: [a, b] } } : { oneOf: [{ required: [a] }, { required: [b] }] });
}

const fileName = text(255).regex(/^(?!\.\.|\.$)[^/\\:\x00-\x1f\x7f]+$/);
const directory = resource.regex(/^\/?(?!\.$)[^/]*$/);
const groupItem = resource.regex(/^\/?(?!\.$)[^/]+$/);
const groupFile = {
  group_id: groupId,
  file_id: groupItem.describe("群文件列表中的 file_id，保留开头的斜杠"),
};
const groupFolder = {
  group_id: groupId,
  folder_id: groupItem.describe("群文件列表中的文件夹 ID，不能是根目录 /"),
};
const fileUpload = {
  file: fileRef,
  name: fileName.optional().describe("在 QQ 显示的文件名，含扩展名，不含目录"),
  upload_file: z.boolean().optional().describe("是否执行上传，默认为 true"),
};
const uploadedFile = z.object({ file_id: z.string().max(1024).nullable() });
const ok = z.object({ ok: z.literal(true) });
const deleteFolder = z.strictObject(groupFolder);
const remove = { destructive: true, receipt: z.null() };

const groupFiles = [
  write(
    "upload_group_file",
    "上传群文件",
    "group",
    choice(
      {
        group_id: groupId,
        ...fileUpload,
        folder: directory.optional().describe("目标文件夹 ID，默认根目录 /"),
        folder_id: directory.optional().describe("folder 的别名，两者最多填一个"),
      },
      "folder",
      "folder_id",
      true,
    ),
    { description: "将文件上传到指定群目录，返回 file_id。", receipt: uploadedFile },
  ),
  write("upload_private_file", "上传私聊文件", "user", z.strictObject({ user_id: userId, ...fileUpload }), {
    description: "默认上传文件并向指定好友发送文件消息，返回 file_id。upload_file 为 false 时不发送。",
    receipt: uploadedFile,
  }),
  write("delete_group_file", "删除群文件", "group", z.strictObject(groupFile), {
    ...remove,
    description: "删除指定群内的一个文件，请先核对群号和 file_id。",
  }),
  write(
    "move_group_file",
    "移动群文件",
    "group",
    z.strictObject({
      ...groupFile,
      parent_directory: directory.describe("当前文件夹 ID，根目录为 /"),
      target_directory: directory.describe("目标文件夹 ID，根目录为 /"),
    }),
    { description: "在同一群内将文件从当前目录移动到目标目录。", receipt: z.null() },
  ),
  write(
    "rename_group_file",
    "重命名群文件",
    "group",
    z.strictObject({
      ...groupFile,
      current_parent_directory: directory.optional().describe("当前文件夹 ID，默认根目录 /"),
      new_name: fileName.describe("新的文件名，含扩展名"),
    }),
    { description: "更改群文件名称，成功时返回 ok。", receipt: ok },
  ),
  write(
    "create_group_file_folder",
    "创建群文件夹",
    "group",
    z.strictObject({
      group_id: groupId,
      name: fileName.describe("新建文件夹的名称"),
      parent_id: directory.optional().describe("父文件夹 ID，默认根目录 /"),
    }),
    {
      description: "在指定群目录创建文件夹，返回 groupItem.folderInfo.folderId。",
      receipt: z.object({ groupItem: z.object({ folderInfo: z.object({ folderId: resource }) }) }),
    },
  ),
  write("delete_group_file_folder", "删除群文件夹", "group", deleteFolder, {
    ...remove,
    description: "删除群文件夹，请先核对 folder_id 和目录内容。",
  }),
  write(
    "rename_group_file_folder",
    "重命名群文件夹",
    "group",
    choice(
      {
        ...groupFolder,
        new_folder_name: fileName.optional().describe("新文件夹名称，与 name 二选一"),
        name: fileName.optional().describe("new_folder_name 的别名"),
      },
      "new_folder_name",
      "name",
    ),
    { description: "按文件夹 ID 更改群文件夹名称。", receipt: z.null() },
  ),
  write("delete_group_folder", "删除群文件夹（兼容接口）", "group", deleteFolder, {
    ...remove,
    description: "与 delete_group_file_folder 执行相同删除操作，请勿重复调用。",
  }),
  write("trans_group_file", "转存群文件", "group", z.strictObject(groupFile), {
    description: "转存指定群文件，成功时返回 ok。",
    receipt: ok,
  }),
] as const;

// The native OCR endpoint also accepts HTTP sources. Restrict it and all
// cache lookups to opaque message IDs, including filename-like media IDs.
const mediaId = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^(?!\.)(?!.*\.\.)[A-Za-z0-9_+{}.=-]+$/);
const cached = {
  file: mediaId.optional().describe("原消息段的缓存媒体标识，与 file_id 二选一"),
  file_id: mediaId.optional().describe("原消息段的媒体 ID，不能传路径或网址"),
};
const media = choice(cached, "file", "file_id");
const ocr = z.strictObject({ image: mediaId.describe("原消息中已缓存的图片 ID") });
const recognize = { description: "识别缓存图片中的文字，返回文本块 texts、坐标和语言 language。" };
const face = {
  emoji_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,128}$/)
    .describe("来自 fetch_custom_face_detail 的 emoji_id"),
};
const mediaActions = [
  read("get_file", "查看缓存媒体信息", media, {
    description:
      "先查图片再查语音缓存，返回 file、url、file_size 和 file_name。群文件请用 get_group_file_url。",
  }),
  read("get_image", "查看缓存图片", media, {
    description: "从当前账号的图片缓存获取文件名、大小和可用的下载地址。",
  }),
  read(
    "get_record",
    "查看或转码缓存语音",
    choice(
      {
        ...cached,
        out_format: z
          .enum(["mp3", "amr", "wma", "m4a", "spx", "ogg", "wav", "flac"])
          .optional()
          .describe("目标音频格式，省略时只返回原语音信息"),
      },
      "file",
      "file_id",
    ),
    {
      description:
        "查询语音缓存。指定 out_format 时使用独立连接转码，单帧上限 4 MiB。成功时附 base64，file_size 仍为原语音大小。",
    },
  ),
  read("ocr_image", "识别缓存图片文字", ocr, recognize),
  read(".ocr_image", "识别缓存图片文字（兼容接口）", ocr, recognize),
  write("add_custom_face", "添加收藏表情", "account", z.strictObject({ file: fileRef }), {
    description: "把图片添加到当前账号的收藏表情，返回 emoji_id。",
    receipt: z.object(face),
  }),
  write("delete_custom_face", "删除收藏表情", "account", z.strictObject(face), {
    ...remove,
    description: "从当前账号的收藏中删除指定表情。",
  }),
  write(
    "modify_custom_face",
    "修改收藏表情备注",
    "account",
    z.strictObject({
      ...face,
      desc: z
        .union([text(), z.literal("")])
        .optional()
        .describe("新备注，省略或传空字符串会清空备注"),
    }),
    { description: "修改当前账号一枚收藏表情的备注。", receipt: z.null(), idempotent: true },
  ),
  write("move_custom_face_to_front", "置顶收藏表情", "account", z.strictObject(face), {
    description: "将指定表情移到当前账号的收藏列表最前。",
    receipt: z.null(),
    idempotent: true,
  }),
  write(
    "download_file",
    "保存 Base64 小文件",
    "account",
    z.strictObject({
      base64: z
        .base64()
        .min(1)
        .max(384 * 1024)
        .meta({ format: undefined }) // Draft 7 contentEncoding, without a nonstandard format.
        .describe("标准 Base64 内容，不含 base64:// 前缀"),
      name: fileName
        .optional()
        .describe("可选文件名，仅保留常见扩展名。存储名由 imdot 随机生成，避免重名覆盖"),
    }),
    {
      description:
        "将 Base64 内容保存到 SnowLuma 的 data/downloads 目录，返回 file 中的 upload:// 引用。引用过期不会删除已保存的文件。",
      destructive: true,
      receipt: z.object({ file: uploaded }),
    },
  ),
] as const;

const flashFile = z.union([
  uploaded,
  z.strictObject({
    file: uploaded,
    name: fileName.optional().describe("该文件在闪传中的显示名称"),
  }),
]);
const fileset = {
  fileset_id: resource.describe("来自 create_flash_task、list_filesets 或 get_fileset_id 的文件集 ID"),
};
const filesetQuery = z.strictObject(fileset);
const fileIndex = z.int32().nonnegative().optional().describe("文件在此文件集中的索引，从 0 开始");
const flashActions = [
  write(
    "create_flash_task",
    "创建闪传任务",
    "account",
    z.strictObject({
      files: z
        .union([...flashFile.options, z.array(flashFile).min(1).max(100)])
        .describe("一个 upload:// 引用、含 file 和可选 name 的对象，或由两者组成的数组，最多 100 项"),
      name: fileName.optional().describe("闪传文件集的名称"),
      thumb_path: uploaded.optional().describe("闪传缩略图的 upload:// 引用"),
    }),
    {
      description: "用已上传的文件创建闪传任务，返回 fileset_id 和相同的 task_id。",
      receipt: z
        .object({ fileset_id: resource, task_id: resource })
        .refine((r) => r.fileset_id === r.task_id),
    },
  ),
  read("get_fileset_info", "查看闪传文件集", filesetQuery, {
    description: "按文件集 ID 查看 fileset_id 和文件列表 file_list。",
  }),
  read("get_flash_file_list", "查看闪传文件列表", filesetQuery, {
    description: "列出指定文件集中的文件，size 为字节数，注意保护分享和下载地址。",
  }),
  read("list_filesets", "列出闪传文件集", z.strictObject({}), {
    description: "列出当前账号的闪传文件集及文件信息。",
  }),
  // Although the native schema also lists file_name, its handler ignores it.
  read("get_flash_file_url", "获取闪传文件直链", z.strictObject({ ...fileset, file_index: fileIndex }), {
    description: "按文件索引获取下载地址 url。按文件名查找请用 download_fileset。",
  }),
  read("get_share_link", "获取闪传分享链接", filesetQuery, {
    description: "返回文件集的分享链接字符串，注意保护链接。",
  }),
  write("delete_flash_file", "删除闪传文件集", "account", filesetQuery, {
    ...remove,
    description: "按 fileset_id 删除闪传文件集，请先核对其中的文件。",
  }),
  write(
    "rename_flash_file",
    "重命名闪传文件集",
    "account",
    z.strictObject({ ...fileset, new_name: fileName.describe("文件集的新名称") }),
    { description: "修改指定闪传文件集的显示名称。", receipt: z.null(), idempotent: true },
  ),
  read(
    "download_fileset",
    "解析闪传下载地址",
    choice(
      {
        ...fileset,
        file_name: fileName.optional().describe("文件集内的文件名，与 file_index 最多填一个"),
        file_index: fileIndex,
      },
      "file_name",
      "file_index",
      true,
    ),
    { description: "仅解析直链 url、文件名 file_name 和字节数 file_size，不下载文件。" },
  ),
  write(
    "send_flash_msg",
    "发送闪传消息",
    "session",
    choice({ ...fileset, group_id: groupId.optional(), user_id: userId.optional() }, "group_id", "user_id"),
    {
      description: "向一个群或一位好友分享文件集。返回的 message_id 为占位值 0，不能用于查询或撤回。",
      receipt: z.object({ message_id: z.literal(0) }),
    },
  ),
  read(
    "get_fileset_id",
    "解析闪传分享码",
    z.strictObject({
      share_code: z
        .string()
        .regex(/^(?:https:\/\/qfile\.qq\.com\/q\/)?[A-Za-z0-9_-]{1,256}$/)
        .describe("QQ 闪传分享码，或 https://qfile.qq.com/q/ 加分享码的官方链接"),
    }),
    { description: "将 QQ 闪传分享码或官方链接解析为 fileset_id。" },
  ),
] as const;

const album = {
  group_id: groupId,
  album_id: resource.describe("来自 get_group_album_list 的相册 ID"),
};
const albumUpload = {
  ...album,
  album_name: text(255).describe("与 album_id 对应的相册名称"),
};
const locator = resource.describe("来自 get_group_album_media_list 的图片 image.lloc 或视频 video.id");
const albumLike = z.strictObject({
  ...album,
  batch_id: z
    .string()
    .regex(/^[0-9]{1,20}$/)
    .describe("媒体列表中 batchId 的十进制字符串"),
  lloc: locator.optional(),
});
const likeReceipt = z.object({
  id: z.string().max(1024).nullish(),
  status: z.int().nullish(),
});
const albumActions = [
  write(
    "upload_image_to_qun_album",
    "上传群相册图片",
    "group",
    z.strictObject({ ...albumUpload, file: fileRef }),
    { description: "将一张图片上传到指定群相册。", receipt: z.null() },
  ),
  write(
    "upload_video_to_qun_album",
    "上传群相册视频",
    "group",
    z.strictObject({ ...albumUpload, file: uploaded }),
    { description: "将已上传的视频添加到指定群相册，返回视频 id。", receipt: z.object({ id: resource }) },
  ),
  write(
    "do_group_album_comment",
    "评论群相册媒体",
    "group",
    z.strictObject({ ...album, lloc: locator, content: text().describe("发布在该图片或视频下的评论正文") }),
    { description: "在指定群相册媒体下发表评论，返回评论 id 等信息。", receipt: z.object({ id: resource }) },
  ),
  write("set_group_album_media_like", "点赞群相册媒体", "group", albumLike, {
    description: "点赞指定批次的群相册媒体，可用 lloc 指定一项。",
    receipt: likeReceipt,
    idempotent: true,
  }),
  write("cancel_group_album_media_like", "取消群相册媒体点赞", "group", albumLike, {
    description: "取消对指定批次群相册媒体的点赞，可用 lloc 指定一项。",
    receipt: likeReceipt,
    idempotent: true,
  }),
  write("del_group_album_media", "删除群相册媒体", "group", z.strictObject({ ...album, lloc: locator }), {
    description: "从指定群相册删除一张图片或一个视频，请先核对媒体标识。",
    destructive: true,
    receipt: z.object({ success: z.literal(true) }),
  }),
] as const;

export const filesActions = [...groupFiles, ...mediaActions, ...flashActions, ...albumActions] as const;
