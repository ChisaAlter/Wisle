import { StatusBar } from 'expo-status-bar';
import { StyleSheet, Text, View } from 'react-native';

export default function App() {
  return (
    <View style={styles.root}>
      <StatusBar style="dark" />
      <Text style={styles.kicker}>Wisle 移动端</Text>
      <Text style={styles.title}>请使用 Wisle Android 应用或系统浏览器扫描电脑端二维码</Text>
      <Text style={styles.lead}>
        请安装 Wisle Android 客户端，或直接使用系统浏览器打开桌面端提供的配对链接。
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#f5f6f7',
    justifyContent: 'center',
    padding: 24,
    gap: 12,
  },
  kicker: {
    color: '#81858c',
    fontSize: 13,
  },
  title: {
    color: '#0f1115',
    fontSize: 22,
    fontWeight: '600',
  },
  lead: {
    color: '#61656b',
    fontSize: 15,
    lineHeight: 22,
  },
});
