#!/usr/bin/env bash
# 每秒输出一个数字，从 1 到 30
for i in $(seq 1 30); do
  echo "$i"
  sleep 1
done
