# S1 积分名单文件（可选）

把 S1 名单文件放在这个文件夹里（`.csv`、`.tsv`、`.json` 都行），后台每次更新都会读取，发布成 `points.json`，网页打开时自动载入，访客不用自己导入。

表头用 `address` 或 `地址`、`name` 或 `用户名`、`points` 或 `积分`、`rank` 或 `排名`，例如：

```
address,username,points,rank
0x1234…,alice,12345,1
```

注意：放进来的名单会随网站公开，任何人都能下载 `points.json`。
